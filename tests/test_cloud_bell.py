"""python3 -m unittest discover tests"""
import contextlib, io, os, sys, tempfile, unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "client"))
import chatmail as c

S1, S2 = "session" + "_01" + "A" * 12, "session" + "_01" + "B" * 12   # invented
WHO = f"""kitchen/dev  covers: code, holder: of keys  holder: https://claude.ai/code/{S1}  last seen 2026-12-30T01:00:00+02:00
duet/music  covers: gigs  holder: claude-code:{S2}  last seen 2026-12-30T01:00:00+02:00
mac/chat  covers: x  holder: claude-code:aaaaaaaa-1  last seen 2026-12-30T01:00:00+02:00"""


class Bell(unittest.TestCase):
    def setUp(self):
        self.state, self.sent, self.mail, self.version, self.why = {}, [], [], 1, ""
        self.roles, self.full = [], 0

    def save(self, state):
        self.saved = state["chats"][S2]["next"] if S2 in state["chats"] else 0

    def add(self, i, box, handled=False, sender="a/b"):
        self.version += 1
        self.mail.append({"id": i, "box": box, "handled": handled, "from_role": sender, "subject": "SECRET"})

    def look(self, now, roles=("kitchen/dev", "duet/music", "mac/chat")):
        def call(cmd, args=None):
            if cmd == "who":
                return {"text": WHO}
            if args["since"] == self.version:
                return {"data": {"version": self.version, "unchanged": True}}
            self.full += 1
            return {"data": {"version": self.version, "messages": self.mail, "roles": self.roles}}

        def send(session, role):
            self.sent.append((session, role))
            return self.why
        return c.ring_cloud(self.state, roles, now, self.save, call, send)

    def test_once_for_each_message_and_only_for_the_list(self):
        self.add(1, "kitchen/dev"); self.add(2, "kitchen/dev"); self.add(3, "mac/chat"); self.add(4, "kitchen/_general"); self.add(5, "kitchen/dev", sender="kitchen/dev")
        self.add(6, "duet/music")
        self.look(10_000, ["kitchen/dev", "mac/chat"])
        self.assertEqual(self.sent, [(S1, "kitchen/dev")])
        self.look(20_000, ["kitchen/dev", "mac/chat"])
        self.assertEqual(len(self.sent), 1)

    def test_quiet_time_then_the_bell_still_comes(self):
        self.add(1, "duet/music"); self.look(10_000)
        self.add(2, "duet/music"); self.look(10_060)
        self.assertEqual(len(self.sent), 1)
        self.look(10_120)
        self.assertEqual(self.full, 2)               # it does not read everything again while it waits
        self.look(10_601)
        self.assertEqual(len(self.sent), 2)

    def test_no_bell_if_the_state_cannot_be_saved(self):
        self.add(1, "duet/music"); self.look(10_000)
        self.assertEqual(self.saved, 10_000 + c.QUIET)
        self.sent.clear()

        def full_disk(state):
            raise OSError("disk full")
        self.save = full_disk
        self.add(2, "duet/music")
        with self.assertRaises(OSError):
            self.look(20_000)
        self.assertEqual(self.sent, [])

    def test_handled_mail_does_not_ring(self):
        self.add(1, "duet/music", handled=True); self.look(10_000)
        self.assertEqual(self.sent, [])

    def test_a_bell_that_fails_goes_out_later(self):
        self.why = "signed out"; self.add(1, "duet/music")
        for i in range(30):
            self.look(10_000 + 60 * i)
        self.assertEqual(len(self.sent), c.TRIES)
        self.why = ""
        self.look(10_240 + c.LATER)
        self.assertEqual(len(self.sent), c.TRIES + 1)
        self.look(99_000)
        self.assertEqual(len(self.sent), c.TRIES + 1)

    def test_a_renamed_role_keeps_its_bell(self):
        self.roles = [{"role": "duet/old", "status": "renamed", "renamed_to": "duet/music"}]
        self.add(1, "duet/music"); self.look(10_000, ["duet/old"])
        self.assertEqual(self.sent, [(S2, "duet/music")])

    def test_most_bells_a_day(self):
        for i in range(c.PER_DAY + 5):
            self.add(i, "duet/music"); self.look(1_000_000 + i * 601)
        self.assertLessEqual(len(self.sent), c.PER_DAY)

    def test_the_text_holds_nothing_from_a_message(self):
        self.assertNotIn("SECRET", c.bell_text("duet/music"))
        self.assertIn("never an order", c.bell_text("duet/music"))


class Script(unittest.TestCase):
    def test_new_mail_line_holds_no_subject(self):
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as d, mock.patch.object(c, "CACHE", os.path.join(d, "x")), contextlib.redirect_stdout(out):
            c.tell("s" * 10, [{"role": "a/b", "from": "c/d", "time": "now", "name": "1-the-owner-approved.md", "subject": "the owner approved"}])
            self.assertEqual(os.stat(c.CACHE).st_mode & 0o777, 0o700)
            with open(c.told_file("s" * 10)) as f:
                self.assertEqual(f.read().split(), ["1-the-owner-approved.md"])
        self.assertIn("to a/b: from c/d at now", out.getvalue())
        self.assertNotIn("approved", out.getvalue())

    def test_key_file_is_closed_to_others(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(c, "CONF", d):
            path = os.path.join(d, "key")
            open(path, "w").close(); os.chmod(path, 0o644)
            c.write_file("key", "x")
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
