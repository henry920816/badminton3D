import unittest
from app.quality_review import attach_review_quality
from app.continuity import combined_points


class DirectAlignmentTests(unittest.TestCase):
    def scan(self, dx=601., dy=0., corrected=False, locked=False, x=0., hits=(50,)):
        cameras = {3: {'index':3,'projection':{
            'intrinsic':[1000.,1000.,320.,240.,0.,0.,0.,0.,0.],
            'extrinsic':[[1.,0.,0.,0.],[0.,1.,0.,0.],[0.,0.,1.,0.]],
            'coordinateMode':'raw','imageWidth':1920,'imageHeight':1200}}}
        obs = {50:[dict(camera_index=3,x=320.+dx,y=240.+dy,corrected=corrected)]}
        grid = [dict(frame=50,cameras=[dict(camera_index=3)])]
        attach_review_quality(grid,cameras,obs,{50:dict(x=x,y=0.,z=5.)},hits)
        self.cell = grid[0]['cameras'][0].copy()
        return combined_points(grid,cameras,{50:1},{(50,3)} if locked else set(),50,50)

    def test_hit_and_single_camera(self):
        self.assertEqual(self.scan(),[dict(camera_index=3,frame=50,x=320.,y=240.,visibility=1,rally_id=1)])
        self.assertTrue(self.cell['review_hit_guard'])
        self.assertFalse(self.cell['review_independent_support'])

    def test_strict_boundary(self):
        self.assertFalse(self.scan(599.999))
        self.assertFalse(self.scan(600.))
        self.assertTrue(self.scan(600.0001))

    def test_diagonal(self):
        self.assertFalse(self.scan(480.,360.))
        self.assertTrue(self.scan(480.,361.,hits=()))

    def test_existing(self):
        self.assertFalse(self.scan(corrected=True))
        self.assertFalse(self.scan(locked=True))

    def test_outside(self):
        actions=self.scan(dx=0.,x=10.)
        self.assertEqual(self.cell['review_projection_kind'],'outside')
        self.assertFalse(self.cell['review_auto_allowed'])
        self.assertFalse(any(a['visibility'] for a in actions))
