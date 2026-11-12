import unittest

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import BigInteger, create_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from app.models import Base, Match, Rally
from app.rally_reviews import (
    RallyReviewPayload,
    delete_rally_review,
    list_rally_reviews,
    save_rally_review,
)


@compiles(BigInteger, "sqlite")
def compile_big_integer_for_sqlite(_type, _compiler, **_kwargs):
    return "INTEGER"


class RallyReviewApiTest(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite+pysqlite:///:memory:")
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()

        match_a = Match(title="a", fps=50.0, duration_frame=1000, cameras=[])
        match_b = Match(title="b", fps=50.0, duration_frame=1000, cameras=[])
        self.db.add_all([match_a, match_b])
        self.db.flush()
        self.match_a = match_a.id
        self.match_b = match_b.id

        rally_a1 = Rally(match_id=self.match_a, rally_index=1, start_frame=100, end_frame=200)
        rally_a2 = Rally(match_id=self.match_a, rally_index=2, start_frame=300, end_frame=400)
        rally_b1 = Rally(match_id=self.match_b, rally_index=1, start_frame=100, end_frame=200)
        self.db.add_all([rally_a1, rally_a2, rally_b1])
        self.db.commit()
        self.rally_a1 = rally_a1.id
        self.rally_a2 = rally_a2.id
        self.rally_b1 = rally_b1.id

    def tearDown(self):
        self.db.close()

    def save(self, match_id, rally_id, remaining, threshold):
        return save_rally_review(
            match_id, rally_id,
            RallyReviewPayload(remaining_frames=remaining, threshold_px=threshold),
            db=self.db,
        )

    def test_put_creates_then_overwrites(self):
        first = self.save(self.match_a, self.rally_a1, 5, 12.0)
        self.save(self.match_a, self.rally_a1, 2, 20.0)

        reviews = list_rally_reviews(self.match_a, db=self.db)["reviews"]
        self.assertEqual(len(reviews), 1)
        self.assertEqual(reviews[0]["rally_id"], self.rally_a1)
        self.assertEqual(reviews[0]["remaining_frames"], 2)
        self.assertEqual(reviews[0]["threshold_px"], 20.0)
        self.assertGreaterEqual(reviews[0]["completed_at"], first["completed_at"])

    def test_delete_reopens_and_is_idempotent(self):
        self.save(self.match_a, self.rally_a1, 0, 12.0)

        result = delete_rally_review(self.match_a, self.rally_a1, db=self.db)
        self.assertEqual(result, {"rally_id": self.rally_a1, "deleted": True})
        self.assertEqual(list_rally_reviews(self.match_a, db=self.db)["reviews"], [])

        again = delete_rally_review(self.match_a, self.rally_a1, db=self.db)
        self.assertEqual(again, {"rally_id": self.rally_a1, "deleted": False})

    def test_rally_of_other_match_is_404(self):
        with self.assertRaises(HTTPException) as put_error:
            self.save(self.match_a, self.rally_b1, 0, 12.0)
        self.assertEqual(put_error.exception.status_code, 404)

        with self.assertRaises(HTTPException) as delete_error:
            delete_rally_review(self.match_a, self.rally_b1, db=self.db)
        self.assertEqual(delete_error.exception.status_code, 404)

        with self.assertRaises(HTTPException) as missing_match:
            list_rally_reviews(999999, db=self.db)
        self.assertEqual(missing_match.exception.status_code, 404)

    def test_payload_validation(self):
        for remaining, threshold in [(-1, 12), (0, 0), (0, float("inf"))]:
            with self.assertRaises(ValidationError):
                RallyReviewPayload(remaining_frames=remaining, threshold_px=threshold)


if __name__ == "__main__":
    unittest.main()
