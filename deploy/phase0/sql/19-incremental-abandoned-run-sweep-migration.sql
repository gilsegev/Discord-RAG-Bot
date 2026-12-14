-- Follow-up to PR #84: stop any abandoned incremental run from freezing the
-- nightly schedule.
--
-- rag_prepare_incremental_schedule_attempt (from 12-phase9c5-scheduled-readiness-
-- migration.sql) now sweeps runs that are still unfinished 2+ hours after they
-- were created, before it counts overlapping runs:
--   * still 'created' while the runtime is unowned and serving -> failed through
--     rag_fail_incremental_run (no drain, no Qdrant mutation yet) + critical
--     alert 'incremental_run_abandoned'. The same night then proceeds.
--   * any later state (draining, maintenance, replacing, validating,
--     rolling_back, review_needed) -> left alone, critical alert
--     'incremental_run_stuck' once per run. These need an operator.
-- The rest of the function is unchanged. Idempotent: CREATE OR REPLACE only.

CREATE OR REPLACE FUNCTION rag_prepare_incremental_schedule_attempt(
    p_attempt_id TEXT,
    p_collection_name TEXT DEFAULT 'tpm_unite_history',
    p_trigger_source TEXT DEFAULT 'scheduled'
) RETURNS TABLE (
    attempt_id TEXT, decision TEXT, schedule_enabled BOOLEAN,
    catchup_completed BOOLEAN, batch_cutoff_sequence BIGINT,
    pending_message_count INTEGER, runtime_state TEXT,
    runtime_revision BIGINT, decision_reasons JSONB,
    qdrant_mutations BOOLEAN
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_config rag_incremental_schedule_config%ROWTYPE;
    v_runtime rag_runtime_state%ROWTYPE;
    v_cutoff BIGINT;
    v_pending INTEGER := 0;
    v_reasons JSONB := '[]'::jsonb;
    v_decision TEXT;
    v_healthy_count INTEGER;
    v_unfinished_count INTEGER;
    v_orphan_work INTEGER;
    v_stale RECORD;
    v_abandoned JSONB := '[]'::jsonb;
    v_sweep_alerts JSONB := '[]'::jsonb;
    v_alert JSONB;
BEGIN
    IF coalesce(p_attempt_id,'')='' OR p_trigger_source NOT IN ('scheduled','manual_dry_run','manual_execute') THEN
        RAISE EXCEPTION 'valid attempt ID and trigger source are required' USING ERRCODE='22023';
    END IF;
    SELECT * INTO v_config FROM rag_incremental_schedule_config
    WHERE collection_name=p_collection_name FOR UPDATE;
    SELECT * INTO v_runtime FROM rag_runtime_state
    WHERE collection_name=p_collection_name FOR UPDATE;
    IF NOT FOUND OR v_config.collection_name IS NULL THEN
        RAISE EXCEPTION 'unknown schedule collection %',p_collection_name USING ERRCODE='P0002';
    END IF;

    -- Abandoned-run sweep (follow-up to PR #84). A run that is still unfinished
    -- long after its attempt blocks every later night as overlapping_incremental_run
    -- (Dec 5-10 and Dec 11-14 2026). Runs still in 'created' have not drained or
    -- touched Qdrant, so they are failed here with the same guarded function an
    -- operator would use, and the night proceeds. Runs in any later state may be
    -- mid-mutation: they are never auto-failed, only escalated once as critical.
    -- Alerts are queued after the attempt row exists (alerts.attempt_id is a FK).
    FOR v_stale IN
        SELECT r.incremental_run_id, r.run_state, r.created_at
        FROM rag_incremental_runs r
        WHERE r.collection_name=p_collection_name
          AND r.run_state NOT IN ('completed','failed')
          AND r.created_at < now() - interval '2 hours'
        ORDER BY r.created_at
    LOOP
        IF v_stale.run_state='created'
           AND v_runtime.runtime_state='serving'
           AND v_runtime.active_incremental_run_id IS NULL THEN
            PERFORM rag_fail_incremental_run(
                v_stale.incremental_run_id,'abandoned_run_sweep',
                'auto-failed by schedule attempt '||p_attempt_id||': run was left created for more than 2 hours',
                jsonb_build_object('auto_failed_by_attempt',p_attempt_id));
            v_abandoned:=v_abandoned||jsonb_build_array(v_stale.incremental_run_id);
            v_sweep_alerts:=v_sweep_alerts||jsonb_build_array(jsonb_build_object(
                'code','incremental_run_abandoned','dedupe','abandoned:'||v_stale.incremental_run_id,
                'payload',jsonb_build_object('run_id',v_stale.incremental_run_id,'run_created_at',v_stale.created_at,
                                             'action','auto_failed','reasons',jsonb_build_array('abandoned_run_auto_failed'))));
        ELSE
            v_sweep_alerts:=v_sweep_alerts||jsonb_build_array(jsonb_build_object(
                'code','incremental_run_stuck','dedupe','stuck:'||v_stale.incremental_run_id,
                'payload',jsonb_build_object('run_id',v_stale.incremental_run_id,'run_state',v_stale.run_state,
                                             'run_created_at',v_stale.created_at,'action','operator_required',
                                             'reasons',jsonb_build_array('stuck_run_needs_operator'))));
        END IF;
    END LOOP;

    SELECT count(*) INTO v_healthy_count FROM rag_corpus_versions
    WHERE collection_name=p_collection_name AND status='healthy';
    SELECT count(*) INTO v_unfinished_count FROM rag_incremental_runs
    WHERE collection_name=p_collection_name AND run_state NOT IN ('completed','failed');
    SELECT count(*) INTO v_orphan_work FROM rag_pending_chunk_work w
    LEFT JOIN rag_discord_messages m ON m.message_id=w.source_message_id
    WHERE w.status IN ('pending','claimed') AND m.message_id IS NULL;
    SELECT count(*),max(capture_sequence) INTO v_pending,v_cutoff FROM (
        SELECT capture_sequence FROM rag_pending_chunk_work
        WHERE status='pending' ORDER BY capture_sequence
        LIMIT v_config.max_messages_per_run
    ) bounded;

    IF v_runtime.runtime_state <> 'serving' THEN v_reasons:=v_reasons||jsonb_build_array('runtime_not_serving'); END IF;
    IF v_unfinished_count > 0 THEN v_reasons:=v_reasons||jsonb_build_array('overlapping_incremental_run'); END IF;
    IF v_healthy_count <> 1 THEN v_reasons:=v_reasons||jsonb_build_array('healthy_corpus_count_invalid'); END IF;
    IF v_orphan_work > 0 THEN v_reasons:=v_reasons||jsonb_build_array('capture_work_orphaned'); END IF;
    IF NOT v_config.catchup_completed THEN v_reasons:=v_reasons||jsonb_build_array('phase9c6_catchup_required'); END IF;
    IF p_trigger_source='scheduled' AND NOT v_config.schedule_enabled THEN
        v_reasons:=v_reasons||jsonb_build_array('schedule_disabled');
        v_decision:='disabled';
    ELSIF jsonb_array_length(v_reasons)>0 THEN
        v_decision:='blocked';
    ELSIF v_pending=0 THEN
        v_decision:='no_work';
    ELSE
        v_decision:='planning';
    END IF;

    INSERT INTO rag_incremental_schedule_attempts(
        attempt_id,collection_name,trigger_source,decision,schedule_enabled,
        catchup_completed,batch_cutoff_sequence,pending_message_count,
        qdrant_mutations,decision_reasons,report
    ) VALUES (
        p_attempt_id,p_collection_name,p_trigger_source,v_decision,
        v_config.schedule_enabled,v_config.catchup_completed,v_cutoff,v_pending,
        false,v_reasons,jsonb_build_object('runtime_state',v_runtime.runtime_state,'runtime_revision',v_runtime.state_revision,'abandoned_runs_failed',v_abandoned)
    ) ON CONFLICT ON CONSTRAINT rag_incremental_schedule_attempts_pkey
      DO UPDATE SET updated_at=now();

    FOR v_alert IN SELECT value FROM jsonb_array_elements(v_sweep_alerts) LOOP
        PERFORM rag_queue_incremental_alert(p_attempt_id,'critical',
            v_alert->>'code',v_alert->>'dedupe',v_alert->'payload');
    END LOOP;

    RETURN QUERY SELECT p_attempt_id,v_decision,v_config.schedule_enabled,
        v_config.catchup_completed,v_cutoff,v_pending,v_runtime.runtime_state,
        v_runtime.state_revision,v_reasons,false;
END
$$;
