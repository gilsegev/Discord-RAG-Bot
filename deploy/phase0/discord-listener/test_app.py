import asyncio
import importlib
import os
import sys
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

from aiohttp import web

os.environ.setdefault("DISCORD_BOT_TOKEN", "test-token")
os.environ.setdefault("DISCORD_AUTHOR_HASH_SALT", "phase10-test-salt")
os.environ.setdefault("DISCORD_ALLOWED_GUILD_ID", "123")
sys.modules.pop("app", None)
app = importlib.import_module("app")


class FeedbackEventTests(unittest.TestCase):
    def listener(self):
        listener = Mock()
        listener.user = SimpleNamespace(id=999)
        listener._is_excluded_channel_id.return_value = False
        return listener

    def payload(self, emoji="👍", user_id=42, guild_id=123, member=None):
        return SimpleNamespace(guild_id=guild_id, channel_id=456, message_id=789,
                               user_id=user_id, emoji=emoji, member=member)

    def test_normalizes_positive_reaction(self):
        event = app.DiscordListener._feedback_event(
            self.listener(), self.payload(), "reaction_added")
        self.assertEqual(event["feedback_type"], "positive")
        self.assertEqual(event["feedback_value"], "thumbs_up")
        self.assertEqual(len(event["feedback_author_id_hash"]), 64)
        self.assertNotIn("user_id", event)

    def test_normalizes_skin_tone_positive_reaction(self):
        event = app.DiscordListener._feedback_event(
            self.listener(), self.payload("👍🏻"), "reaction_added")
        self.assertEqual(event["feedback_type"], "positive")
        self.assertEqual(event["feedback_value"], "thumbs_up")
        self.assertEqual(event["reaction_name"], "👍🏻")

    def test_normalizes_negative_removal(self):
        event = app.DiscordListener._feedback_event(
            self.listener(), self.payload("👎"), "reaction_removed")
        self.assertEqual(event["feedback_type"], "negative")
        self.assertEqual(event["event_kind"], "reaction_removed")

    def test_ignores_unsupported_reaction(self):
        self.assertIsNone(app.DiscordListener._feedback_event(
            self.listener(), self.payload("🎉"), "reaction_added"))

    def test_ignores_other_guild(self):
        self.assertIsNone(app.DiscordListener._feedback_event(
            self.listener(), self.payload(guild_id=321), "reaction_added"))

    def test_ignores_bot_reaction(self):
        self.assertIsNone(app.DiscordListener._feedback_event(
            self.listener(), self.payload(user_id=999), "reaction_added"))

    def test_ignores_other_bot_reaction(self):
        self.assertIsNone(app.DiscordListener._feedback_event(
            self.listener(), self.payload(member=SimpleNamespace(bot=True)),
            "reaction_added"))


class MessageCaptureEnvelopeTests(unittest.TestCase):
    def listener(self):
        listener = Mock()
        listener.user = SimpleNamespace(id=999)
        return listener

    def message(self, *, thread=False, reply=False, direct_mention=False):
        parent = SimpleNamespace(id=456, name="general") if thread else None
        channel = SimpleNamespace(
            id=789 if thread else 456,
            name="a-thread" if thread else "general",
            parent_id=parent.id if parent else None,
            parent=parent,
        )
        message_type = (
            app.discord.MessageType.reply
            if reply else app.discord.MessageType.default
        )
        return SimpleNamespace(
            id=1234,
            guild=SimpleNamespace(id=123),
            channel=channel,
            author=SimpleNamespace(id=42, name="member-name", bot=False),
            mentions=[SimpleNamespace(id=999)] if direct_mention else [],
            reference=SimpleNamespace(message_id=1111) if reply else None,
            created_at=datetime(2026, 7, 25, 12, 0, tzinfo=timezone.utc),
            type=message_type,
            attachments=[SimpleNamespace(id=1)],
            webhook_id=None,
            content="How should I prepare?",
        )

    def test_normal_channel_capture_envelope(self):
        event = app.DiscordListener._message_event(
            self.listener(), self.message(), duplicate=False)
        self.assertTrue(event["capture_candidate"])
        self.assertEqual(event["channel_id"], "456")
        self.assertEqual(event["parent_channel_id"], "456")
        self.assertEqual(event["parent_channel_name"], "general")
        self.assertIsNone(event["thread_id"])
        self.assertIsNone(event["thread_name"])
        self.assertIsNone(event["parent_message_id"])
        self.assertEqual(event["author_display_name"], "member-name")
        self.assertEqual(event["message_created_at"], "2026-07-25T12:00:00+00:00")
        self.assertTrue(event["has_attachments"])
        self.assertFalse(event["is_system_event"])

    def test_thread_reply_capture_envelope(self):
        event = app.DiscordListener._message_event(
            self.listener(),
            self.message(thread=True, reply=True, direct_mention=True),
            duplicate=True,
        )
        self.assertEqual(event["trigger_source"], "discord_active")
        self.assertEqual(event["channel_id"], "789")
        self.assertEqual(event["parent_channel_id"], "456")
        self.assertEqual(event["parent_channel_name"], "general")
        self.assertEqual(event["thread_id"], "789")
        self.assertEqual(event["thread_name"], "a-thread")
        self.assertEqual(event["parent_message_id"], "1111")
        self.assertEqual(event["message_type"], "reply")
        self.assertTrue(event["is_duplicate"])

    def test_bot_role_mention_is_direct(self):
        # Discord's @ autocomplete offers the bot's managed role (same name as
        # the bot). Mentioning it must count as a direct mention (Dec 14 2026).
        message = self.message()
        message.role_mentions = [SimpleNamespace(id=555, tags=SimpleNamespace(bot_id=999))]
        message.raw_role_mentions = [555]
        event = app.DiscordListener._message_event(
            self.listener(), message, duplicate=False)
        self.assertEqual(event["trigger_source"], "discord_active")
        self.assertTrue(event["is_direct_mention"])
        self.assertTrue(event["allow_discord_post"])

    def test_bot_self_role_raw_mention_is_direct(self):
        # Role cache miss: role_mentions empty, but the raw ID is the bot's own role.
        message = self.message()
        message.role_mentions = []
        message.raw_role_mentions = [555]
        message.guild = SimpleNamespace(id=123, self_role=SimpleNamespace(id=555))
        event = app.DiscordListener._message_event(
            self.listener(), message, duplicate=False)
        self.assertEqual(event["trigger_source"], "discord_active")

    def test_other_role_mention_stays_passive(self):
        message = self.message()
        message.role_mentions = [
            SimpleNamespace(id=556, tags=None),
            SimpleNamespace(id=557, tags=SimpleNamespace(bot_id=1000)),
        ]
        message.raw_role_mentions = [556, 557]
        message.guild = SimpleNamespace(id=123, self_role=SimpleNamespace(id=555))
        event = app.DiscordListener._message_event(
            self.listener(), message, duplicate=False)
        self.assertEqual(event["trigger_source"], "discord_passive")
        self.assertFalse(event["is_direct_mention"])
        self.assertFalse(event["allow_discord_post"])

    def test_plain_message_stays_passive(self):
        event = app.DiscordListener._message_event(
            self.listener(), self.message(), duplicate=False)
        self.assertEqual(event["trigger_source"], "discord_passive")
        self.assertFalse(event["allow_discord_post"])

    def test_thread_starter_is_not_corpus_eligible_message_type(self):
        message = self.message(thread=True)
        message.type = app.discord.MessageType.thread_starter_message
        event = app.DiscordListener._message_event(
            self.listener(), message, duplicate=False)
        self.assertTrue(event["is_system_event"])


class FakeChannel:
    """A channel that records when the typing indicator starts and stops."""

    def __init__(self, channel_id=456, fails=False):
        self.id = channel_id
        self.name = "general"
        self.fails = fails
        self.typing_now = False
        self.typing_starts = 0

    def typing(self):
        return self

    async def __aenter__(self):
        self.typing_starts += 1
        if self.fails:
            raise RuntimeError("missing permission")
        self.typing_now = True

    async def __aexit__(self, *args):
        self.typing_now = False


class RepeatedQuestionTests(unittest.IsolatedAsyncioTestCase):
    """Run the real listener against a stand-in for n8n that holds each reply until released."""

    async def asyncSetUp(self):
        self.received = []
        self.release = asyncio.Event()
        self.reply = {"status": "answered", "discord_response_message_id": "1"}
        self.reply_code = 200

        async def intake(request):
            event = await request.json()
            self.received.append(event)
            if event["is_duplicate"] or not event["is_direct_mention"]:
                return web.json_response({"final_status": "ignored"})
            await self.release.wait()
            return web.json_response(self.reply, status=self.reply_code)

        server = web.Application()
        server.router.add_post("/", intake)
        self.runner = web.AppRunner(server)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]

        url = patch.object(app, "N8N_INTAKE_URL", f"http://127.0.0.1:{port}/")
        user = patch.object(app.DiscordListener, "user", SimpleNamespace(id=999))
        self.clock = 1000.0
        clock = patch.object(app, "time", SimpleNamespace(monotonic=lambda: self.clock))
        for item in (url, user, clock):
            item.start()
            self.addCleanup(item.stop)
        self.listener = app.DiscordListener()
        await self.listener.setup_hook()
        self.channel = FakeChannel()
        self.next_id = 0

    async def asyncTearDown(self):
        self.release.set()
        await self.listener.close()
        await self.runner.cleanup()

    async def ask(self, text="<@999> How do I prepare?", *, author=42, channel=None,
                  reply_to=None, bot=False, tagged=True):
        self.next_id += 1
        await self.listener.on_message(SimpleNamespace(
            id=self.next_id, guild=SimpleNamespace(id=123), channel=channel or self.channel,
            author=SimpleNamespace(id=author, name="member", bot=bot),
            mentions=[SimpleNamespace(id=999)] if tagged else [],
            reference=SimpleNamespace(message_id=reply_to) if reply_to else None,
            created_at=datetime(2026, 12, 25, tzinfo=timezone.utc),
            type=app.discord.MessageType.default, attachments=[], webhook_id=None, content=text))

    async def finish(self):
        self.release.set()
        await asyncio.wait_for(self.listener.delivery_queue.join(), 5)
        await asyncio.sleep(0)
        await asyncio.sleep(0)

    def answered(self):
        return [event["discord_message_id"] for event in self.received if not event["is_duplicate"]]

    async def test_same_question_three_times_is_answered_once_and_all_are_saved(self):
        await self.ask()
        await self.ask("<@999>   how do i prepare")
        await self.ask("<@!999> How do I prepare?!")
        await self.finish()
        self.assertEqual(self.answered(), ["1"])
        # Repeats still reach intake, which saves every message to the history.
        self.assertEqual([event["discord_message_id"] for event in self.received], ["1", "2", "3"])
        self.assertTrue(all(event["capture_candidate"] for event in self.received))

    async def test_five_different_questions_are_all_answered(self):
        for number in range(5):
            await self.ask(f"<@999> question {number}")
        await self.finish()
        self.assertEqual(self.answered(), ["1", "2", "3", "4", "5"])

    async def test_other_member_channel_or_replied_to_message_is_not_a_repeat(self):
        await self.ask("<@999> can you answer this?", reply_to=70)
        await self.ask("<@999> can you answer this?", reply_to=71)
        await self.ask("<@999> can you answer this?", reply_to=70, author=43)
        await self.ask("<@999> can you answer this?", reply_to=70, channel=FakeChannel(457))
        await self.finish()
        self.assertEqual(self.answered(), ["1", "2", "3", "4"])

    async def test_repeat_window_ends_after_a_minute(self):
        await self.ask()
        await self.finish()
        self.clock += 59
        await self.ask()
        self.clock += 1
        await self.ask()
        await self.finish()
        self.assertEqual(self.answered(), ["1", "3"])

    async def test_question_still_waiting_after_a_minute_is_not_queued_twice(self):
        await self.ask()
        self.clock += 90
        await self.ask()
        await self.finish()
        self.assertEqual(self.answered(), ["1"])

    async def test_asking_again_works_after_a_failure_or_refusal(self):
        for reply, code in (
            ({"status": "failed", "discord_response_message_id": "1"}, 200),
            ({"status": "refused", "discord_response_message_id": "1"}, 200),
            ({"status": "answered", "discord_response_message_id": None}, 200),
            ({}, 500),
        ):
            with self.subTest(reply=reply, code=code):
                self.received.clear()
                self.reply, self.reply_code = reply, code
                await self.ask()
                await self.finish()
                await self.ask()
                await self.finish()
                self.assertEqual(len(self.answered()), 2)

    async def test_question_dropped_by_a_full_queue_can_be_asked_again(self):
        with patch.object(self.listener, "delivery_queue", asyncio.Queue(maxsize=1)) as queue:
            queue.put_nowait({})
            await self.ask()
        self.assertEqual(self.listener.asked_at, {})
        self.assertEqual(self.listener.typing_tasks, {})

    async def test_typing_shows_at_once_and_stops_after_the_last_answer(self):
        await self.ask("<@999> first")
        await self.ask("<@999> second")
        await asyncio.sleep(0)
        self.assertTrue(self.channel.typing_now)
        self.assertEqual(self.channel.typing_starts, 1)
        await self.finish()
        self.assertFalse(self.channel.typing_now)
        self.assertEqual(self.listener.typing_tasks, {})

    async def test_no_typing_for_untagged_or_bot_messages(self):
        await self.ask("just chatting", tagged=False)
        await self.ask(bot=True)
        await self.finish()
        self.assertEqual(self.channel.typing_starts, 0)

    async def test_typing_failure_does_not_affect_the_answer(self):
        self.channel.fails = True
        await self.ask()
        await self.finish()
        self.assertEqual(self.answered(), ["1"])


class WebhookAuthenticationTests(unittest.TestCase):
    def test_webhook_secret_defaults_to_empty(self):
        self.assertEqual(app.N8N_WEBHOOK_SHARED_SECRET, "")


if __name__ == "__main__":
    unittest.main()
