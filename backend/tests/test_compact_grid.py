import json
import unittest
from unittest.mock import patch
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from app.main import get_traj_2d_camera_grid
from app.models import Base, Match, Rally, BallTraj, BallPosition2D, BallPosition2DCorrection


class CompactGridTest(unittest.TestCase):
    def test_original_corrected_missing_and_hidden(self):
        engine = create_engine("sqlite://")
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            camera = dict(id="cam0", index=0, projection=dict(
                intrinsic=[1000.,1000.,320.,240.,0.,0.,0.,0.,0.],
                extrinsic=[[1.,0.,0.,0.],[0.,1.,0.,0.],[0.,0.,1.,0.]],
                coordinateMode="raw", imageWidth=640, imageHeight=480))
            db.add(Match(id=1,title="grid",fps=50,cameras=[camera],duration_frame=100))
            db.add(Rally(id=1,match_id=1,rally_index=1,start_frame=20,end_frame=40))
            db.add(BallTraj(id=1,match_id=1,frame=20,t_sec=.4,x=0.,y=0.,z=5.))
            for f in (20,21,22):
                db.add(BallPosition2D(id=f,match_id=1,camera_index=0,frame=f,visibility=1,x=555.,y=220.))
            for f in (20,21):
                db.add(BallPosition2DCorrection(id=f,match_id=1,camera_index=0,frame=f,
                       visibility=int(f==20),x=320.,y=240.))
            db.commit()
            for source in ("original","corrected"):
                full=get_traj_2d_camera_grid(1,20,23,db,source)
                with patch("app.main.scan_2d_camera_grid",side_effect=AssertionError):
                    compact=json.loads(get_traj_2d_camera_grid(1,20,23,db,source,True).body)
                self.assertEqual(len(compact),4)
                for row,reference in zip(compact,full):
                    self.assertEqual(row["frame"],reference["frame"])
                    c=row["cameras"][0]
                    self.assertIn("review_error_px",c)
                    self.assertEqual(c,{key:reference["cameras"][0][key] for key in c})
        engine.dispose()
