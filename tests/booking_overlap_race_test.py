"""Race tests for the booking overlap trigger.

The product rejects a second reservation only by reading public.bookings inside
public.check_booking_overlap and then inserting or updating. These tests run
that trigger, as installed from supabase_schema.sql, under the server's
read-committed isolation. A second write is issued only after the first
statement has finished and before that transaction commits.

They fail while two overlapping reservations can both commit. They pass when
the database keeps a single crew on a slot for every overlapping insert and
update, including when the second statement is already running before the
first transaction commits. Re-reading the same bookings table between the
check and the write is not enough: that read still cannot see the
uncommitted row.

Run (PostgreSQL must be reachable through the local postgres superuser):

    sudo -u postgres python3 -m unittest tests/booking_overlap_race_test.py
"""

import threading
import time
import unittest
import uuid
from pathlib import Path

import psycopg2
from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT


REPO_ROOT = Path(__file__).resolve().parents[1]
SCHEMA_PATH = REPO_ROOT / "supabase_schema.sql"
DB_NAME = "delebaad_booking_overlap_test"
SOCKET = "/var/run/postgresql"

# auth.uid() as installed by supabase/postgres
# migrations/db/init-scripts/00000000000001-auth-schema.sql.
# The booking insert policy calls this function.
AUTH_UID_SQL = """
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
"""


def admin_connect(dbname):
    return psycopg2.connect(dbname=dbname, user="postgres", host=SOCKET)


def new_id():
    return str(uuid.uuid4())


class BookingOverlapRaceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._create_database()
        cls.admin = admin_connect(DB_NAME)
        cls.admin.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
        cls._install_product_schema(cls.admin)
        cls.member_a = new_id()
        cls.member_b = new_id()
        cls.outsider = new_id()
        cls._create_user(cls.admin, cls.member_a, "member-a@example.test")
        cls._create_user(cls.admin, cls.member_b, "member-b@example.test")
        cls._create_user(cls.admin, cls.outsider, "outsider@example.test")

    @classmethod
    def tearDownClass(cls):
        if getattr(cls, "admin", None) is not None:
            cls.admin.close()
        maintenance = admin_connect("postgres")
        maintenance.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
        with maintenance.cursor() as cur:
            cur.execute(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = %s AND pid <> pg_backend_pid()",
                (DB_NAME,),
            )
            cur.execute(f'DROP DATABASE IF EXISTS "{DB_NAME}"')
        maintenance.close()

    def setUp(self):
        self.boat = new_id()
        self.other_boat = new_id()
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO public.boats (id, name) VALUES (%s, 'shared'), (%s, 'other')",
                (self.boat, self.other_boat),
            )
            cur.execute(
                """
                INSERT INTO public.boat_members (user_id, boat_id, member_role) VALUES
                  (%s, %s, 'sejler'),
                  (%s, %s, 'sejler'),
                  (%s, %s, 'sejler')
                """,
                (
                    self.member_a,
                    self.boat,
                    self.member_b,
                    self.boat,
                    self.member_a,
                    self.other_boat,
                ),
            )

    def tearDown(self):
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM public.bookings WHERE boat_id IN (%s, %s)", (self.boat, self.other_boat))
            cur.execute("DELETE FROM public.boat_members WHERE boat_id IN (%s, %s)", (self.boat, self.other_boat))
            cur.execute("DELETE FROM public.boats WHERE id IN (%s, %s)", (self.boat, self.other_boat))

    def test_sequential_overlap_is_rejected(self):
        self._insert_committed(self.member_a, self.boat, "2026-09-01 06:00+00", "2026-09-01 09:00+00")
        with self._member(self.member_b) as (conn, cur):
            with self.assertRaises(psycopg2.Error):
                self._insert(cur, self.member_b, self.boat, "2026-09-01 08:00+00", "2026-09-01 11:00+00")
                conn.commit()
            conn.rollback()
        self.assertEqual(self._booking_count(self.boat), 1)
        self.assertEqual(self._overlap_pairs(self.boat), 0)

    def test_same_statement_and_same_transaction_overlaps_are_rejected(self):
        with self._member(self.member_a) as (conn, cur):
            with self.assertRaises(psycopg2.Error):
                cur.execute(
                    """
                    INSERT INTO public.bookings (boat_id, user_id, start_date, end_date) VALUES
                      (%s, %s, '2026-09-02 06:00+00', '2026-09-02 09:00+00'),
                      (%s, %s, '2026-09-02 06:00+00', '2026-09-02 09:00+00')
                    """,
                    (self.boat, self.member_a, self.boat, self.member_a),
                )
                conn.commit()
            conn.rollback()
        self.assertEqual(self._booking_count(self.boat), 0)

        with self._member(self.member_a) as (conn, cur):
            self._insert(cur, self.member_a, self.boat, "2026-09-02 06:00+00", "2026-09-02 09:00+00")
            with self.assertRaises(psycopg2.Error):
                self._insert(cur, self.member_a, self.boat, "2026-09-02 07:00+00", "2026-09-02 10:00+00")
                conn.commit()
            conn.rollback()
        self.assertEqual(self._booking_count(self.boat), 0)

    def test_adjacent_slots_and_other_boats_are_allowed(self):
        first, second = self._race_writes(
            self.member_a,
            self.member_b,
            (
                self._insert_sql(),
                (self.boat, self.member_a, "2026-09-03 06:00+00", "2026-09-03 09:00+00"),
            ),
            (
                self._insert_sql(),
                (self.boat, self.member_b, "2026-09-03 09:00+00", "2026-09-03 12:00+00"),
            ),
        )
        self.assertTrue(first.committed and second.committed, (first.error, second.error))
        self.assertEqual(self._booking_count(self.boat), 2)
        self.assertEqual(self._overlap_pairs(self.boat), 0)
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM public.bookings WHERE boat_id = %s", (self.boat,))

        first, second = self._race_writes(
            self.member_a,
            self.member_a,
            (
                self._insert_sql(),
                (self.boat, self.member_a, "2026-09-04 06:00+00", "2026-09-04 09:00+00"),
            ),
            (
                self._insert_sql(),
                (self.other_boat, self.member_a, "2026-09-04 06:00+00", "2026-09-04 09:00+00"),
            ),
        )
        self.assertTrue(first.committed and second.committed, (first.error, second.error))
        self.assertEqual(self._overlap_pairs(self.boat), 0)
        self.assertEqual(self._overlap_pairs(self.other_boat), 0)
        self.assertEqual(self._booking_count(self.boat), 1)
        self.assertEqual(self._booking_count(self.other_boat), 1)

    def test_outsider_cannot_insert_and_member_cannot_update_someone_else(self):
        with self._member(self.outsider) as (conn, cur):
            with self.assertRaises(psycopg2.Error) as caught:
                self._insert(cur, self.outsider, self.boat, "2026-09-05 06:00+00", "2026-09-05 09:00+00")
                conn.commit()
            conn.rollback()
        self.assertEqual(caught.exception.pgcode, "42501")
        self.assertEqual(self._booking_count(self.boat), 0)

        booking = self._insert_committed(
            self.member_a, self.boat, "2026-09-05 06:00+00", "2026-09-05 09:00+00"
        )
        with self._member(self.member_b) as (conn, cur):
            cur.execute(
                """
                UPDATE public.bookings
                SET start_date = '2026-09-05 12:00+00', end_date = '2026-09-05 15:00+00'
                WHERE id = %s
                """,
                (booking,),
            )
            self.assertEqual(cur.rowcount, 0)
            conn.commit()
        self.assertEqual(self._rows_covering(self.boat, "2026-09-05 12:00+00", "2026-09-05 15:00+00"), 0)
        self.assertEqual(self._rows_covering(self.boat, "2026-09-05 06:00+00", "2026-09-05 09:00+00"), 1)

    def test_one_member_two_parallel_inserts_of_the_same_slot(self):
        # Attack path: one member sends two inserts for the same boat and slot
        # before either transaction commits.
        self._assert_one_winner(
            self.member_a,
            self.member_a,
            (
                self._insert_sql(),
                (self.boat, self.member_a, "2026-09-06 06:00+00", "2026-09-06 09:00+00"),
            ),
            (
                self._insert_sql(),
                (self.boat, self.member_a, "2026-09-06 06:00+00", "2026-09-06 09:00+00"),
            ),
            "2026-09-06 06:00+00",
            "2026-09-06 09:00+00",
        )

    def test_two_members_parallel_inserts_overlap(self):
        cases = [
            ("2026-09-07 06:00+00", "2026-09-07 09:00+00", "2026-09-07 06:00+00", "2026-09-07 09:00+00"),
            ("2026-09-08 06:00+00", "2026-09-08 10:00+00", "2026-09-08 08:00+00", "2026-09-08 12:00+00"),
            ("2026-09-09 06:00+00", "2026-09-09 15:00+00", "2026-09-09 09:00+00", "2026-09-09 12:00+00"),
        ]
        for start_a, end_a, start_b, end_b in cases:
            with self.subTest(start_a=start_a, start_b=start_b):
                with self.admin.cursor() as cur:
                    cur.execute("DELETE FROM public.bookings WHERE boat_id = %s", (self.boat,))
                self._assert_one_winner(
                    self.member_a,
                    self.member_b,
                    (self._insert_sql(), (self.boat, self.member_a, start_a, end_a)),
                    (self._insert_sql(), (self.boat, self.member_b, start_b, end_b)),
                    start_b,
                    end_b,
                )

    def test_parallel_updates_onto_the_same_slot(self):
        booking_a = self._insert_committed(
            self.member_a, self.boat, "2026-09-10 06:00+00", "2026-09-10 09:00+00"
        )
        booking_b = self._insert_committed(
            self.member_b, self.boat, "2026-09-10 18:00+00", "2026-09-10 21:00+00"
        )
        target = ("2026-09-10 12:00+00", "2026-09-10 15:00+00")
        self._assert_one_winner(
            self.member_a,
            self.member_b,
            (self._update_sql(), (target[0], target[1], booking_a)),
            (self._update_sql(), (target[0], target[1], booking_b)),
            target[0],
            target[1],
        )
        self.assertEqual(self._booking_count(self.boat), 2)

    def test_parallel_insert_and_update_onto_the_same_slot(self):
        booking_a = self._insert_committed(
            self.member_a, self.boat, "2026-09-11 06:00+00", "2026-09-11 09:00+00"
        )
        target = ("2026-09-11 12:00+00", "2026-09-11 15:00+00")
        self._assert_one_winner(
            self.member_a,
            self.member_b,
            (self._update_sql(), (target[0], target[1], booking_a)),
            (self._insert_sql(), (self.boat, self.member_b, target[0], target[1])),
            target[0],
            target[1],
        )

    def _assert_one_winner(self, user_a, user_b, write_a, write_b, window_start, window_end):
        first, second = self._race_writes(user_a, user_b, write_a, write_b)
        self.assertEqual(
            self._overlap_pairs(self.boat),
            0,
            f"overlapping reservations committed ({first.error!r}, {second.error!r})",
        )
        self.assertEqual(
            self._rows_covering(self.boat, window_start, window_end),
            1,
            f"expected exactly one committed reservation in the contested slot; "
            f"a={first.committed} b={second.committed} errors=({first.error!r}, {second.error!r})",
        )
        self.assertNotEqual(
            first.committed,
            second.committed,
            "one of the two concurrent writes must be stored and the other rejected",
        )

    def _race_writes(self, user_a, user_b, write_a, write_b):
        """Run write_b after write_a has executed and before its transaction commits.

        write_* is (sql, params). The second statement starts only once the
        first call has returned, so its overlap check runs against the still
        uncommitted first write. If that statement blocks, the first
        transaction is committed so the waiter can finish.
        """
        conn_a = self._open_member(user_a)
        conn_b = self._open_member(user_b)
        ready = threading.Event()
        finished = threading.Event()
        outcome_b = WriteOutcome()

        def run_second():
            if not ready.wait(10):
                return
            cur = conn_b.cursor()
            try:
                cur.execute("SHOW transaction_isolation")
                outcome_b.isolation = cur.fetchone()[0]
                cur.execute(write_b[0], write_b[1])
                outcome_b.rowcount = cur.rowcount
            except Exception as exc:
                outcome_b.error = exc
                conn_b.rollback()
            finally:
                finished.set()

        worker = threading.Thread(target=run_second)
        worker_started = False
        cur_a = conn_a.cursor()
        outcome_a = WriteOutcome()
        try:
            cur_a.execute("SHOW transaction_isolation")
            outcome_a.isolation = cur_a.fetchone()[0]
            cur_a.execute(write_a[0], write_a[1])
            outcome_a.rowcount = cur_a.rowcount
            # The second check runs only after this statement has returned,
            # while its row is still uncommitted.
            ready.set()
            worker.start()
            worker_started = True
            saw_lock = False
            deadline = time.monotonic() + 5
            while not finished.is_set() and time.monotonic() < deadline:
                if self._backend_waiting_on_lock(conn_b.get_backend_pid()):
                    saw_lock = True
                    break
                time.sleep(0.02)
            if finished.is_set():
                conn_a.commit()
                outcome_a.committed = True
            elif saw_lock:
                conn_a.commit()
                outcome_a.committed = True
                self.assertTrue(
                    finished.wait(10),
                    "blocked write did not finish after the first transaction committed",
                )
            else:
                self.fail("second write neither finished nor waited on the first transaction")
            if outcome_b.error is None:
                conn_b.commit()
                outcome_b.committed = True
        finally:
            ready.set()
            if worker_started:
                worker.join(15)
            conn_a.close()
            conn_b.close()

        self.assertEqual(outcome_a.isolation, "read committed")
        self.assertEqual(outcome_b.isolation, "read committed")
        self.assertIsNone(outcome_a.error)
        return outcome_a, outcome_b

    def _insert_committed(self, user_id, boat_id, start, end):
        with self._member(user_id) as (conn, cur):
            booking_id = self._insert(cur, user_id, boat_id, start, end)
            conn.commit()
            return booking_id

    def _insert(self, cur, user_id, boat_id, start, end):
        booking_id = new_id()
        cur.execute(
            """
            INSERT INTO public.bookings (id, boat_id, user_id, start_date, end_date)
            VALUES (%s, %s, %s, %s, %s)
            """,
            (booking_id, boat_id, user_id, start, end),
        )
        return booking_id

    def _insert_sql(self):
        return """
            INSERT INTO public.bookings (boat_id, user_id, start_date, end_date)
            VALUES (%s, %s, %s, %s)
        """

    def _update_sql(self):
        return """
            UPDATE public.bookings
            SET start_date = %s, end_date = %s
            WHERE id = %s
        """

    def _backend_waiting_on_lock(self, pid):
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT wait_event_type FROM pg_stat_activity WHERE pid = %s",
                (pid,),
            )
            row = cur.fetchone()
        return row is not None and row[0] == "Lock"

    def _booking_count(self, boat_id):
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM public.bookings WHERE boat_id = %s", (boat_id,))
            return cur.fetchone()[0]

    def _rows_covering(self, boat_id, start, end):
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM public.bookings
                WHERE boat_id = %s AND start_date < %s AND end_date > %s
                """,
                (boat_id, end, start),
            )
            return cur.fetchone()[0]

    def _overlap_pairs(self, boat_id):
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM public.bookings left_row
                JOIN public.bookings right_row
                  ON left_row.boat_id = right_row.boat_id
                 AND left_row.id < right_row.id
                WHERE left_row.boat_id = %s
                  AND left_row.start_date < right_row.end_date
                  AND left_row.end_date > right_row.start_date
                """,
                (boat_id,),
            )
            return cur.fetchone()[0]

    def _member(self, user_id):
        return _MemberSession(self._open_member(user_id))

    def _open_member(self, user_id):
        conn = admin_connect(DB_NAME)
        conn.autocommit = True
        with conn.cursor() as cur:
            # PostgREST serves a member request as the authenticated role.
            # The claim read by auth.uid() is set for that session.
            cur.execute("SET ROLE authenticated")
            cur.execute("SELECT set_config('request.jwt.claim.sub', %s, false)", (user_id,))
            cur.execute("SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED")
        conn.autocommit = False
        return conn

    @staticmethod
    def _create_database():
        maintenance = admin_connect("postgres")
        maintenance.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
        with maintenance.cursor() as cur:
            cur.execute(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = %s AND pid <> pg_backend_pid()",
                (DB_NAME,),
            )
            cur.execute(f'DROP DATABASE IF EXISTS "{DB_NAME}"')
            cur.execute(f'CREATE DATABASE "{DB_NAME}"')
        maintenance.close()

    @staticmethod
    def _install_product_schema(conn):
        with conn.cursor() as cur:
            cur.execute("CREATE SCHEMA IF NOT EXISTS auth")
            cur.execute(
                """
                CREATE TABLE auth.users (
                  id uuid PRIMARY KEY,
                  email text UNIQUE,
                  raw_user_meta_data jsonb
                )
                """
            )
            cur.execute(AUTH_UID_SQL)
            cur.execute("CREATE SCHEMA IF NOT EXISTS storage")
            cur.execute(
                """
                CREATE TABLE storage.buckets (
                  id text PRIMARY KEY,
                  name text,
                  public boolean
                )
                """
            )
            cur.execute(
                """
                CREATE TABLE storage.objects (
                  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                  bucket_id text
                )
                """
            )
            # Roles and default grants from supabase/postgres
            # migrations/db/init-scripts/00000000000000-initial-schema.sql.
            # Tables created by the product schema then receive the API grants.
            cur.execute(
                """
                DO $$
                BEGIN
                  CREATE ROLE authenticated NOLOGIN NOINHERIT;
                EXCEPTION
                  WHEN duplicate_object THEN NULL;
                END
                $$
                """
            )
            cur.execute("GRANT USAGE ON SCHEMA public TO authenticated")
            cur.execute("GRANT USAGE ON SCHEMA auth TO authenticated")
            cur.execute(
                "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated"
            )
            cur.execute(
                "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO authenticated"
            )
            cur.execute(
                "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO authenticated"
            )
        schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
        with conn.cursor() as cur:
            cur.execute(schema_sql)

    @staticmethod
    def _create_user(conn, user_id, email):
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO auth.users (id, email, raw_user_meta_data)
                VALUES (%s, %s, '{}'::jsonb)
                """,
                (user_id, email),
            )


class _MemberSession:
    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        return self.conn, self.conn.cursor()

    def __exit__(self, exc_type, exc, tb):
        self.conn.close()


class WriteOutcome:
    def __init__(self):
        self.committed = False
        self.rowcount = 0
        self.error = None
        self.isolation = None


if __name__ == "__main__":
    unittest.main()
