"""Find short 2D interruptions using original 3D and four local anchors."""
from math import hypot, dist
from .quality_review import image_size, AGREE_PX


def xy(point):
    return point['x'], point['y']


def continuity_points(grid, cameras, membership, locked, start, end):
    tracks = {}
    for row in grid:
        for cell in row['cameras']:
            tracks.setdefault(cell['camera_index'], {})[row['frame']] = cell
    result = []
    for camera, track in tracks.items():
        size = image_size(cameras[camera])
        if not size:
            continue
        scale = min(1.5, max(.5, hypot(*size) / hypot(1920, 1200)))
        limit = min(AGREE_PX, max(10., 16 * scale))
        anchors = {}
        for f, cell in track.items():
            obs = cell['review_observed_2d']
            if (cell['review_projection_kind'] == 'inside' and obs and
                    cell['review_error_px'] is not None and cell['review_error_px'] <= limit
                    and 0 <= obs['x'] < size[0] and 0 <= obs['y'] < size[1]):
                anchors[f] = xy(obs)
        for left in sorted(anchors):
            if left-1 not in anchors or left+1 in anchors:
                continue
            right = next((f for f in range(left+2, left+5) if f in anchors), None)
            if right is None or right+1 not in anchors or right <= start or left >= end:
                continue
            rid = membership.get(left)
            if rid is None or any(membership.get(f) != rid or f not in track or track[f]['review_hit_guard']
                                  for f in range(left-1, right+2)):
                continue
            a, b, c, d = [anchors[f] for f in (left-1, left, right, right+1)]
            v = tuple((c[k]-b[k])/(right-left) for k in (0, 1))
            tolerance = min(22*scale, max(10*scale, .22*hypot(*v)))
            if any(dist(v, (q[0]-p[0], q[1]-p[1])) > tolerance for p,q in ((a,b),(c,d))):
                continue
            segment = []
            for f in range(left+1, right):
                cell = track[f]
                if ((f,camera) in locked or cell['review_manual_protected']
                        or cell['review_projection_kind'] != 'inside'
                        or not cell['review_independent_support']
                        or cell['review_other_conflict_count'] >= cell['review_other_support_count']
                        or cell['review_issue_kind'] in ('multiview_conflict','independent_label_support')):
                    break
                point = cell['review_projected_2d']
                predicted = tuple(b[k]+(f-left)*v[k] for k in (0,1))
                error = dist(xy(point), predicted)
                if error > tolerance:
                    break
                obs = cell['review_observed_2d']
                if obs and (cell['review_error_px'] <= AGREE_PX
                            or dist(xy(obs), predicted) < max(2*tolerance, error+16*scale)):
                    break
                segment.append(dict(frame=f, camera_index=camera, x=point['x'], y=point['y'],
                                    kind='jump' if obs else 'gap', rally_id=rid))
            else:
                result.extend(a for a in segment if start <= a["frame"] <= end)
    return result


def combined_points(grid, cameras, membership, locked, start, end):
    actions = []
    reserved = set(locked)
    for row in grid:
        f = row['frame']
        if membership.get(f) is None:
            continue
        for cell in row['cameras']:
            index = cell['camera_index']
            key = (f, index)
            if key in reserved or cell['review_manual_protected']:
                continue
            if (cell['review_status'] == 'auto_fix' and cell['review_auto_allowed']
                    and cell['review_action'] == 'move_to_3d' and cell['review_candidate_2d']):
                point = cell['review_candidate_2d']
                visible = 1
                # 在同一批掃描內讓已修正的鄰點成為軌跡錨點。
                cell.update(review_observed_2d=point, review_error_px=0.)
            elif (cell['review_status'] == 'outside_view'
                  and cell['review_issue_kind'] in ('outside_view', 'missing_projection')
                  and cell['review_observed_2d'] is not None):
                point = dict(x=0., y=0.)
                visible = 0
            else:
                continue
            reserved.add(key)
            if start <= f <= end:
                actions.append(dict(frame=f, camera_index=index, visibility=visible,
                                    x=point['x'], y=point['y'], rally_id=membership[f]))
    actions.extend(continuity_points(grid, cameras, membership, reserved, start, end))
    return actions
