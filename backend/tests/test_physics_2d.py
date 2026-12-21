import unittest
from math import hypot
from unittest.mock import patch
from sqlalchemy import BigInteger, create_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from app.continuity_routes import repair_once
from app.edit_history import undo_2d_edit, redo_2d_edit
from app.models import Base, Match, Rally, BallPosition2D, BallPosition2DCorrection, BallTraj, Hit
from app.trajectory3d_refit import simulate_flight
from app.triangulation import project_raw_point


@compiles(BigInteger, "sqlite")
def integer_type(*args, **kwargs):
    return "INTEGER"


class Physics2DTest(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite+pysqlite:///:memory:")
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        self.addCleanup(engine.dispose)
        self.addCleanup(self.db.close)
        cameras = [dict(index=i, id=f"cam{i}", projection=dict(
            intrinsic=[1000.,1000.,960.,600.,0.,0.,0.,0.,0.],
            extrinsic=[[1.,0.,0.,offset],[0.,1.,0.,0.],[0.,0.,1.,0.]],
            coordinateMode="raw",imageWidth=1920,imageHeight=1200))
            for i,offset in enumerate((0.,-1.,.75))]
        self.db.add(Match(id=1,title="flight",fps=50,cameras=cameras,duration_frame=200))
        self.db.add(Rally(id=1,match_id=1,rally_index=1,start_frame=90,end_frame=119))
        trajectory,_ = simulate_flight([-.5,-.8,5.],[2.,-3.,.4],90,119,50.,.4)
        self.expected = {}
        self.original = {}
        for frame, point in enumerate(trajectory,90):
            xyz = dict(zip("xyz",map(float,point)))
            for i,camera in enumerate(cameras):
                pos = project_raw_point(xyz,camera)
                row = BallPosition2D(match_id=1,camera_index=i,frame=frame,visibility=1,x=pos["x"],y=pos["y"])
                self.db.add(row)
                self.original[frame,i] = row
                self.expected[frame,i] = pos
        self.db.commit()

    def change(self, frame, jump=False, i=0):
        row = self.original[frame,i]
        if jump:
            row.x += 175
        else:
            row.visibility = 0
            row.x = row.y = 0.

    def run_once(self):
        self.db.commit()
        return repair_once(1,db=self.db)

    def corrections(self):
        return self.db.query(BallPosition2DCorrection).all()

    def test_mixed_missing_3d_and_batch_undo(self):
        for f in range(100,110):
            self.change(f,jump=f%2)
        result = self.run_once()
        self.assertEqual((result["physics_gaps"],result["physics_jumps"],result["points"]),(5,5,10))
        self.assertFalse(self.db.query(BallTraj).count())
        for row in self.corrections():
            self.assertEqual(row.camera_index,0)
            true = self.expected[row.frame,0]
            self.assertLess(hypot(row.x-true["x"],row.y-true["y"]),1.)
        self.assertEqual(self.run_once()["points"],0)
        undo_2d_edit(1,self.db)
        self.assertEqual(len(self.corrections()),0)
        redo_2d_edit(1,self.db)
        self.assertEqual(len(self.corrections()),10)
        self.assertEqual(self.original[100,0].visibility,0)

    def test_single_jump(self):
        self.change(104,True)
        self.assertEqual(self.run_once()["physics_jumps"],1)

    def test_hit_protected(self):
        self.change(104,True)
        self.db.add(Hit(match_id=1,rally_id=1,ball_round=1,hit_frame=99))
        self.assertEqual(self.run_once()["points"],0)

    def test_too_long(self):
        for f in range(100,111):
            self.change(f)
        self.assertEqual(self.run_once()["points"],0)

    def test_unconfirmed(self):
        self.change(104)
        self.change(104,i=1)
        self.assertEqual(self.run_once()["points"],0)

    def test_hidden_lock(self):
        self.db.add(BallPosition2DCorrection(match_id=1,frame=104,camera_index=0,
                                             visibility=0,x=0.,y=0.))
        self.assertEqual(self.run_once()["points"],0)
        self.assertEqual(self.corrections()[0].visibility,0)

    def test_peer_conflict(self):
        self.change(104)
        self.original[104,1].y += 130
        self.assertEqual(self.run_once()["points"],0)

    def test_rally_boundary(self):
        self.db.query(Rally).one().end_frame = 103
        self.db.add(Rally(id=2,match_id=1,rally_index=2,start_frame=104,end_frame=119))
        self.change(104)
        self.assertEqual(self.run_once()["points"],0)

    def test_chunk_boundary(self):
        for f in range(101,108):
            self.change(f)
        with patch("app.dataset_blue_cleanup.FRAME_CHUNK",15):
            self.assertEqual(self.run_once()["physics_gaps"],7)
        self.assertEqual(len(self.corrections()),7)

    def test_fit_failure(self):
        self.change(104)
        with patch("app.physics_2d.solve_flight",side_effect=ValueError("invalid flight")):
            self.assertEqual(self.run_once()["points"],0)


    def test_bad_3d_does_not_overwrite_peers(self):
        self.change(104, True)
        self.db.add(BallTraj(match_id=1,frame=104,t_sec=2.08,x=-5.,y=0.,z=5.))
        result = self.run_once()
        self.assertEqual((result["points"],result["physics_jumps"]),(1,1))
        self.assertEqual(self.corrections()[0].camera_index,0)
        self.assertEqual(self.db.query(BallTraj).one().x,-5.)

    def test_partial_visible_correction(self):
        self.change(104, True)
        self.db.add(BallPosition2DCorrection(match_id=1,frame=104,camera_index=0,
                                             visibility=1,x=700.,y=380.))
        self.assertEqual(self.run_once()["points"],0)
        self.assertEqual(self.corrections()[0].x,700.)

    def add_impact(self):
        points,_ = simulate_flight([-.5,-.8,5.],[2.,-3.,.4],90,119,50.,.4)
        for frame,point in enumerate(points,90):
            self.db.add(BallTraj(match_id=1,frame=frame,t_sec=frame/50.,
                                 **dict(zip("xyz",map(float, point)))))
        self.db.add(Hit(match_id=1,rally_id=1,ball_round=1,hit_frame=104))
        for f in range(101,106):
            self.original[f,0].x = 1550.
            self.original[f,0].y = 315.

    def test_hit_distractor_undo(self):
        self.add_impact()
        result = self.run_once()
        self.assertEqual((result["hit_distractors"], result["points"]), (5,5))
        for row in self.corrections():
            self.assertEqual(row.camera_index,0)
            self.assertAlmostEqual(row.x,self.expected[row.frame,0]["x"])
        self.assertEqual(self.run_once()["points"],0)
        undo_2d_edit(1,self.db)
        self.assertEqual(len(self.corrections()),0)
        redo_2d_edit(1,self.db)
        self.assertEqual(len(self.corrections()),5)

    def test_hit_moving_track_protected(self):
        self.add_impact()
        self.original[103,0].x += 60
        self.assertEqual(self.run_once()["points"],0)

    def test_hit_manual_lock(self):
        self.add_impact()
        self.db.add(BallPosition2DCorrection(match_id=1,frame=104,camera_index=0,
                                             visibility=1,x=1550.,y=315.))
        self.assertEqual(self.run_once()["points"],0)

    def test_hit_insufficient_peers(self):
        self.add_impact()
        self.change(104,i=1)
        self.assertEqual(self.run_once()["points"],0)

    def test_hit_split_rally(self):
        self.add_impact()
        self.db.query(Rally).one().end_frame = 103
        self.db.add(Rally(id=2,match_id=1,rally_index=2,start_frame=104,end_frame=119))
        self.assertEqual(self.run_once()["points"],0)
