import unittest
from types import SimpleNamespace
from app.quality_review import attach_review_quality
from app.review_repair_routes import _verified_visual
from app.triangulation import project_raw_point
from test_quality_review_optimization import camera

class VisualTests(unittest.TestCase):
    def cell(self, dy=35, corrected=False, hits=(), count=2, visual=True):
        cams={i:camera(i,tx) for i,tx in enumerate((0.,-1.,.5))}
        point=dict(x=.1,y=.2,z=5.)
        obs=[dict(camera_index=i,**project_raw_point(point,cams[i])) for i in [*range(count),2]]
        obs[-1]['y']+=dy
        obs[-1]['corrected']=corrected
        grid=[dict(frame=100,cameras=[dict(camera_index=2)])]
        return attach_review_quality(grid,cams,{100:obs},{100:point},hits,visual=visual)[0]['cameras'][0]

    def test_medium_requires_explicit_visual_mode(self):
        self.assertFalse(self.cell(visual=False)['visual_eligible'])
        c=self.cell()
        self.assertTrue(c['visual_eligible'])
        self.assertFalse(c['review_auto_allowed'])

    def test_protections(self):
        for kw in [dict(dy=20),dict(hits=[104]),dict(corrected=True),dict(count=1)]:
            self.assertFalse(self.cell(**kw)['visual_eligible'])

    def test_stale_or_forged_target(self):
        c=self.cell()
        s=SimpleNamespace(x=440.,y=315.,px=440.,py=280.)
        self.assertEqual(_verified_visual(c,s),c['review_projected_2d'])
        s.px+=1
        self.assertIsNone(_verified_visual(c,s))
        s.px-=1
        s.y+=1
        self.assertIsNone(_verified_visual(c,s))
