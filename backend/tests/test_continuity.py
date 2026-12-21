import unittest
from app.continuity import continuity_points
from app.quality_review import attach_review_quality
from app.triangulation import project_raw_point


class ContinuityTest(unittest.TestCase):
    def setUp(self):
        self.cameras = {i: {'index':i, 'projection': {
            'intrinsic':[1000.,1000.,320.,240.,0.,0.,0.,0.,0.],
            'extrinsic':[[1.,0.,0.,tx],[0.,1.,0.,0.],[0.,0.,1.,0.]],
            'coordinateMode':'raw','imageWidth':640,'imageHeight':480}}
            for i,tx in enumerate((0.,-1.,.5))}
        self.frames = range(95,109)
        self.points = {f:dict(x=(f-100)*.025,y=.2,z=5.) for f in self.frames}
        self.obs = {f:[dict(camera_index=i, **project_raw_point(self.points[f],c))
                       for i,c in self.cameras.items()] for f in self.frames}
        self.rids = dict.fromkeys(self.frames,1)
        self.locked = set()

    def scan(self,hits=(),start=95,end=108):
        grid = [dict(frame=f,cameras=[dict(camera_index=i) for i in self.cameras]) for f in self.frames]
        attach_review_quality(grid,self.cameras,self.obs,self.points,hits)
        return continuity_points(grid,self.cameras,self.rids,self.locked,start,end)

    def test_three_missing(self):
        for f in range(100,103):
            self.obs[f].pop()
        self.assertEqual([(a['frame'],a['kind'],a['x']) for a in self.scan()],
                         [(100,'gap',420.),(101,'gap',425.),(102,'gap',430.)])

    def test_mixed_chunk(self):
        self.obs[100].pop()
        self.obs[101][2]['y'] += 31
        self.assertEqual([a['kind'] for a in self.scan(end=100)],['gap'])
        self.assertEqual([a['kind'] for a in self.scan(start=101)],['jump'])

    def test_small_error(self):
        self.obs[100][2]['y'] += 15
        self.assertFalse(self.scan())

    def test_protected(self):
        self.obs[100][2].update(corrected=True,y=400.)
        self.assertFalse(self.scan())
        self.obs[100].pop()
        self.locked.add((100,2))
        self.assertFalse(self.scan())

    def test_guard(self):
        self.obs[100].pop()
        self.assertFalse(self.scan([105]))
        self.rids[101]=2
        self.assertFalse(self.scan())

    def test_long(self):
        for f in range(100,104):
            self.obs[f].pop()
        self.assertFalse(self.scan())

    def test_no_support(self):
        self.obs[100]=self.obs[100][:1]
        self.assertFalse(self.scan())

    def test_missing_3d(self):
        self.obs[100].pop()
        self.points.pop(100)
        self.assertFalse(self.scan())

    def test_bad_3d(self):
        self.obs[100].pop()
        self.points[100]['y'] += .4
        for obs in self.obs[100]:
            obs['y'] += 80.
        self.assertFalse(self.scan())

    def test_turn(self):
        self.obs[100].pop()
        self.obs[98][2]['x'] += 10
        self.assertFalse(self.scan())

    def combined(self, locked=(), start=95,end=108):
        from app.continuity import combined_points
        grid = [dict(frame=f,cameras=[dict(camera_index=i) for i in self.cameras]) for f in self.frames]
        attach_review_quality(grid,self.cameras,self.obs,self.points)
        return combined_points(grid,self.cameras,self.rids,locked,start,end)

    def test_single_batch(self):
        self.obs[100][2]['y'] += 90
        self.obs[101].pop()
        self.points.pop(105)
        result = self.combined()
        self.assertEqual(len(result),5)
        keys = {(a['frame'],a['camera_index']):a.get('visibility',1) for a in result}
        self.assertEqual(keys,{(100,2):1,(101,2):1,(105,0):0,(105,1):0,(105,2):0})

    def test_scope_and_protection(self):
        self.points.pop(105)
        self.obs[100][2]['y'] += 90
        self.assertEqual(self.combined({(100,2)},end=104),[])
        self.assertEqual(len(self.combined({(105,1)},start=105)),2)
        self.rids[105]=None
        self.assertEqual(self.combined(start=105),[])
