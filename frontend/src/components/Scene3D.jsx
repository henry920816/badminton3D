import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Html, Line, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { useAppStore } from '../store.js';
import { loadSmplForwardModel } from '../utils/smplForwardAssets.js';
import { MAX_FRAME_GAP, toThreeVector } from '../utils/ballPath.js';
import { useRallyBallData } from '../utils/useRallyBallData.js';
import { scoreAtFrame } from '../utils/matchScore.js';
import { buildSafePreviewSegments } from '../utils/trajectory3dPreview.js';
import { buildRefitPolyline, isFrameInRange, normalizeRefitRange } from '../utils/trajAnchorRefit.js';
const SHUTTLECOCK_OBJ_URL = '/models/shuttlecock/shuttlecock.obj';
const SHUTTLECOCK_MODEL_SCALE = 0.016;
const SHUTTLECOCK_HEAD_AXIS = new THREE.Vector3(0, 1, 0);

// 估計球頭朝向時，鄰近取樣點超過這麼多格就不採用
const BALL_DIRECTION_MAX_GAP = 3;

// 黃色追尾往回涵蓋多少秒
const BALL_TRAIL_SECONDS = 0.8;
let shuttlecockObjectPromise = null;
async function loadShuttlecockObject() {
  if (!shuttlecockObjectPromise) {
    shuttlecockObjectPromise = (async () => {
      const materials = await new MTLLoader().setPath('/models/shuttlecock/').loadAsync('shuttlecock.mtl');
      materials.preload();
      const object = await new OBJLoader().setMaterials(materials).loadAsync(SHUTTLECOCK_OBJ_URL);

      // 軌跡點代表的是整支羽球的視覺中心，所以模型要以 bbox 中心對齊，
      // 不是以軟木塞對齊
      const box = new THREE.Box3().setFromObject(object);
      const center = box.getCenter(new THREE.Vector3());
      object.traverse(child => {
        if (!child.isMesh) return;
        child.castShadow = true;
        child.receiveShadow = true;
        child.geometry = child.geometry.clone();
        child.geometry.translate(-center.x, -center.y, -center.z);
        child.geometry.rotateX(Math.PI / 2);
        child.geometry.scale(SHUTTLECOCK_MODEL_SCALE, SHUTTLECOCK_MODEL_SCALE, SHUTTLECOCK_MODEL_SCALE);
        child.geometry.computeVertexNormals();
      });
      return object;
    })();
  }
  return shuttlecockObjectPromise;
}
function AnimatedTrajectory({
  points
}) {
  const currentFrame = useAppStore(s => s.currentFrame);
  const fps = useAppStore(s => s.fps) || 60;
  // 羽球第一人稱時鏡頭就在球裡面，不畫球的模型
  const ridingShuttle = useAppStore(s => s.firstPersonTarget === 'shuttle');
  const [shuttlecockObject, setShuttlecockObject] = useState(null);
  useEffect(() => {
    let cancelled = false;
    loadShuttlecockObject().then(object => {
      if (!cancelled) setShuttlecockObject(object.clone(true));
    }).catch(err => {
      console.warn('Shuttlecock OBJ unavailable:', err);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 全程路徑只跟軌跡資料有關，不隨播放位置重算
  const pathVectors = useMemo(() => (points || []).map(toThreeVector), [points]);
  const {
    ballPos,
    ballDir,
    ballQuat
  } = useMemo(() => {
    const missing = {
      ballPos: null,
      ballDir: null,
      ballQuat: null
    };
    if (!points?.length) return missing;

    // 軌跡資料、SMPL 姿態、影片都只存在於整數格上。
    // 這裡若內插出小數格的位置，球就會領先人體與影片最多半格，
    // 殺球時那是 60 公分，比任何模型對位的誤差都大。
    const index = points.findIndex(point => point.frame === currentFrame);

    // 偵測中斷的那幾格本來就沒有球，寧可不畫也不要內插出一顆假的
    if (index === -1) return missing;
    const ballPos = toThreeVector(points[index]);
    const previous = points[index - 1];
    const next = points[index + 1];

    // 中央差分比前向差分更接近當地切線；鄰點缺太多格就退回單側
    const from = previous && currentFrame - previous.frame <= BALL_DIRECTION_MAX_GAP ? toThreeVector(previous) : ballPos;
    const to = next && next.frame - currentFrame <= BALL_DIRECTION_MAX_GAP ? toThreeVector(next) : ballPos;
    const ballDir = to.clone().sub(from);
    const hasDirection = ballDir.lengthSq() > 1e-8;
    const ballQuat = hasDirection ? new THREE.Quaternion().setFromUnitVectors(SHUTTLECOCK_HEAD_AXIS, ballDir.normalize()) : null;
    return {
      ballPos,
      ballDir: hasDirection ? ballDir : null,
      ballQuat
    };
  }, [points, currentFrame]);
  useEffect(() => {
    // 沒球或方向算不出來的格子保留上一格的姿勢，第一人稱鏡頭就停在原地
    if (ballPos && ballDir) shuttlePoseRef.current = {
      eye: ballPos,
      forward: ballDir
    };
  }, [ballPos, ballDir]);
  useEffect(() => () => {
    shuttlePoseRef.current = null;
  }, [points]);
  const trailVectors = useMemo(() => {
    if (!points?.length) return [];
    const trailFrames = Math.round(BALL_TRAIL_SECONDS * fps);
    const inWindow = frame => frame <= currentFrame && frame >= currentFrame - trailFrames;

    // 追尾走的是灰線的同一條路
    return points.filter(point => inWindow(point.frame)).map(toThreeVector);
  }, [points, currentFrame, fps]);
  if (pathVectors.length < 2) return null;
  return <group>
      <Line points={pathVectors} lineWidth={1.5} color="#6b7280" opacity={0.3} transparent />

      {trailVectors.length > 1 && <Line points={trailVectors} lineWidth={3.5} color="#fcd34d" />}

      {ballPos && <group position={[ballPos.x, ballPos.y, ballPos.z]} quaternion={ballQuat || undefined}>
          {ridingShuttle ? null : shuttlecockObject ? <primitive object={shuttlecockObject} /> : <mesh>
              <sphereGeometry args={[0.08, 16, 16]} />
              <meshStandardMaterial color="#ffffff" emissive="#fbbf24" emissiveIntensity={1.2} />
            </mesh>}
          <pointLight distance={3} intensity={3} color="#fcd34d" />
        </group>}

    </group>;
}

// 2D 標註兩兩重建的軌跡。斷超過 MAX_FRAME_GAP 格就不連，和擊球偵測
// 認定「偵測中斷」的標準一樣
function PairwiseTrajectory({
  points
}) {
  const currentFrame = useAppStore(s => s.currentFrame);

  // 和 ball_traj 的球一樣只在整數格上畫，這一格沒有重建點就不畫，
  // 不內插出一個假的位置
  const currentPosition = useMemo(() => {
    const point = (points || []).find(item => item.frame === currentFrame);
    return point ? toThreeVector(point) : null;
  }, [points, currentFrame]);
  const segments = useMemo(() => {
    const result = [];
    let current = [];
    for (const point of points || []) {
      const last = current[current.length - 1];
      if (last && point.frame - last.frame > MAX_FRAME_GAP) {
        if (current.length > 1) result.push(current.map(toThreeVector));
        current = [];
      }
      current.push(point);
    }
    if (current.length > 1) result.push(current.map(toThreeVector));
    return result;
  }, [points]);
  return <group>
      {segments.map((segment, index) => <Line key={index} points={segment} lineWidth={1.5} color="#fb7185" opacity={0.8} transparent />)}

      {currentPosition && <mesh position={currentPosition}>
          <sphereGeometry args={[0.03, 16, 16]} />
          <meshBasicMaterial color="#fb7185" />
        </mesh>}
    </group>;
}
// 3D 物理修復：範圍內每一格的 2D 重建點都會自動拿去擬合。
// 還沒設範圍時點一下設起點、再點一下設終點；範圍內點一下剔除 / 恢復。
// 範圍是兩次擊球之間的一段飛行；固定的頭尾點畫成天藍色
function RefitPointsLayer({
  points
}) {
  const repairMode = useAppStore(s => s.bottomView === 'projection2d');
  const trajRefit = useAppStore(s => s.trajRefit);
  const meta = useAppStore(s => s.trajRefitPreviewMeta);
  const setTrajRefitBound = useAppStore(s => s.setTrajRefitBound);
  const toggleTrajRefitExcluded = useAppStore(s => s.toggleTrajRefitExcluded);
  const range = normalizeRefitRange(trajRefit.startFrame, trajRefit.endFrame);
  const outlierFrames = useMemo(() => new Set((meta?.observations || []).filter(item => item.status === 'outlier').map(item => item.frame)), [meta]);
  const pinnedPoints = useMemo(() => (meta?.observations || []).filter(item => item.status === 'pinned'), [meta]);
  if (!repairMode) return null;
  const excludedFrames = new Set(trajRefit.excludedFrames);
  return <group>
      {(points || []).map(point => {
      const inRange = isFrameInRange(range, point.frame);
      let color = '#fda4af';
      let radius = 0.028;
      let opacity = 0.6;
      if (range && !inRange) {
        radius = 0.02;
        opacity = 0.2;
      } else if (inRange && excludedFrames.has(point.frame)) {
        color = '#71717a';
        opacity = 0.5;
      } else if (inRange && outlierFrames.has(point.frame)) {
        opacity = 0.25;
      } else if (inRange) {
        color = '#f43f5e';
        radius = 0.034;
        opacity = 0.95;
      }
      const onClick = event => {
        if (range && !inRange) return;
        if (pinnedPoints.some(pin => pin.frame === point.frame)) return;
        event.stopPropagation();
        if (!range) {
          setTrajRefitBound(trajRefit.startFrame == null ? 'start' : 'end', point.frame);
        } else {
          toggleTrajRefitExcluded(point.frame);
        }
      };
      return <mesh key={point.frame} position={toThreeVector(point)} onClick={onClick}>
            <sphereGeometry args={[radius, 10, 10]} />
            <meshBasicMaterial color={color} transparent opacity={opacity} />
          </mesh>;
    })}
      {pinnedPoints.map(pin => <mesh key={`pin-${pin.frame}`} position={toThreeVector(pin)}>
          <sphereGeometry args={[0.055, 14, 14]} />
          <meshBasicMaterial color="#38bdf8" />
        </mesh>)}
    </group>;
}
function Trajectory3DPreview() {
  const points = useAppStore(s => s.traj3DPreviewPoints) || [];
  const currentFrame = useAppStore(s => s.currentFrame);
  const hits = useAppStore(s => s.hits) || [];
  const fps = useAppStore(s => s.fps) || 50;
  const isRefit = useMemo(() => points.some(p => Number.isInteger(p?.segment_index)), [points]);

  // 物理修復的預覽本身就是擬合出來的一段飛行弧線，整段連起來；
  // 其他預覽用 buildSafePreviewSegments，未確認的點不相連
  const {
    segments,
    excludedFrames
  } = useMemo(() => {
    if (isRefit) {
      return {
        segments: buildRefitPolyline(points),
        excludedFrames: new Set()
      };
    }
    return buildSafePreviewSegments(points, hits, fps);
  }, [isRefit, points, hits, fps]);
  const active = points.find(p => p.frame === currentFrame);
  const activeIsSafe = isRefit || active?.status === 'auto' && !excludedFrames.has(currentFrame);
  const activeColor = activeIsSafe ? '#34d399' : '#fbbf24';
  return <group>
      {segments.map((path, i) => <Line key={i} points={path.map(toThreeVector)} color="#34d399" opacity={0.85} transparent lineWidth={2.0} />)}
      {active && <mesh position={toThreeVector(active)}>
          <sphereGeometry args={[0.055, 12, 12]} />
          <meshBasicMaterial color={activeColor} />
        </mesh>}
    </group>;
}
function PlaybackController() {
  const playing = useAppStore(s => s.playing);
  const setPlaying = useAppStore(s => s.setPlaying);
  const playbackRate = useAppStore(s => s.playbackRate);
  const currentTime = useAppStore(s => s.currentTime);
  const setCurrentTime = useAppStore(s => s.setCurrentTime);
  const selection = useAppStore(s => s.selection);
  const durationSec = useAppStore(s => s.durationSec);
  useFrame((state, delta) => {
    if (!playing) return;
    let nextTime = currentTime + delta * playbackRate;
    if (selection.inTime != null && selection.outTime != null) {
      if (nextTime > selection.outTime) nextTime = selection.inTime;
      if (nextTime < selection.inTime) nextTime = selection.inTime;
    } else if (durationSec && nextTime >= durationSec) {
      nextTime = durationSec;
      setPlaying(false);
    }
    setCurrentTime(nextTime);
  });
  return null;
}
function getLocalPoseFrame(playerReplay, frame) {
  const frames = playerReplay?.frames;
  if (!frames?.length) return null;
  const localFrame = frame - (playerReplay.start_frame || 0);

  // 取「不超過目前這格」的最後一個有效姿態
  let best = null;
  for (const item of frames) {
    if ((item.local_frame ?? 0) > localFrame) break;
    if (item.valid === false) continue;
    best = item;
  }
  if (best) return best;

  // 還沒走到第一個有效姿態就先擺出它。
  // 這有兩種情況：一是播到 rally 之間的空檔，此時 localFrame 是負的；
  // 二是 rally 開頭本來就有一段 valid=false 的空資料（實測約 48 格、
  // 也就是 1 秒）。兩種情況下人體都不該整個消失 —— 球的軌跡在這時候
  // 已經切到下一個 rally 了，人也應該跟著出現。
  return frames.find(item => item.valid !== false) || null;
}
function sourceToThreePositions(source) {
  const out = new Float32Array(source.length);
  for (let i = 0; i < source.length; i += 3) {
    out[i] = source[i];
    out[i + 1] = -source[i + 1];
    out[i + 2] = -source[i + 2];
  }
  return out;
}
const SMPL_JOINT_COUNT = 24;
const SMPL_POSE_FEATURE_COUNT = 207;
const SMPL_POSEDIRS_TEXTURE_WIDTH = 2048;
// 帶貼圖的球拍（由 badminton_dataset/body_models/racket/build_textured_racket.py 產生），
// 頂點座標與 racket.obj 完全相同，下面的拍頂常數照樣適用
const RACKET_GLB_URL = '/models/racket/racket_textured.glb';
const RACKET_SCALE = 1;
const RACKET_PIVOT = new THREE.Vector3(0, 0, 0);
const RACKET_OFFSET = new THREE.Vector3(0, 0, 0);

// 拍頂（拍框最遠端）在 local 座標的位置，racket.obj 的 x 最小值
const RACKET_TIP = new THREE.Vector3(-0.674, 0, 0);

// 拍頂移動小於這個距離(公尺)就不寫回 store，避免每個 render frame 都觸發更新
const RACKET_TIP_EPSILON = 1e-4;

// 每格都要算，共用暫存物件避免在 render loop 裡配置記憶體
const racketTipScratch = new THREE.Vector3();
let racketObjectPromise = null;

// 取目前顯示中球拍的拍頂，轉回軌跡點用的 raw 座標（three 座標的 y、z 反號）
function getRacketTipPoint(racket) {
  if (!racket?.visible) return null;
  const tip = racketTipScratch.copy(RACKET_TIP).applyMatrix4(racket.matrix);
  return {
    x: tip.x,
    y: -tip.y,
    z: -tip.z
  };
}
function isSameRacketTip(first, second) {
  if (!first || !second) return first === second;
  return Math.abs(first.x - second.x) < RACKET_TIP_EPSILON && Math.abs(first.y - second.y) < RACKET_TIP_EPSILON && Math.abs(first.z - second.z) < RACKET_TIP_EPSILON;
}
function createSmplPoseDirectionsTexture(posedirs) {
  const scalarCount = posedirs.length;
  const height = Math.ceil(scalarCount / (SMPL_POSEDIRS_TEXTURE_WIDTH * 4));
  const data = new Float32Array(SMPL_POSEDIRS_TEXTURE_WIDTH * height * 4);
  data.set(posedirs);
  const texture = new THREE.DataTexture(data, SMPL_POSEDIRS_TEXTURE_WIDTH, height, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;
  return texture;
}
function createSmplMaterial(color, poseDirections, vertexCount) {
  const uniforms = {
    smplJointMatrices: {
      value: Array.from({
        length: SMPL_JOINT_COUNT
      }, () => new THREE.Matrix4())
    },
    smplPoseFeatures: {
      value: new Float32Array(SMPL_POSE_FEATURE_COUNT)
    },
    smplTranslation: {
      value: new THREE.Vector3()
    },
    smplPoseDirections: {
      value: poseDirections
    },
    smplPoseDirectionsSize: {
      value: new THREE.Vector2(poseDirections.image.width, poseDirections.image.height)
    },
    smplCoordinateCount: {
      value: vertexCount * 3
    }
  };
  const material = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.66,
    metalness: 0
  });
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>
uniform mat4 smplJointMatrices[24];
uniform float smplPoseFeatures[207];
uniform vec3 smplTranslation;
uniform sampler2D smplPoseDirections;
uniform vec2 smplPoseDirectionsSize;
uniform float smplCoordinateCount;
attribute float smplVertexIndex;
attribute vec4 smplWeight0;
attribute vec4 smplWeight1;
attribute vec4 smplWeight2;
attribute vec4 smplWeight3;
attribute vec4 smplWeight4;
attribute vec4 smplWeight5;

float smplPoseDirection(float scalarIndex) {
  float texelIndex = floor(scalarIndex * 0.25);
  float component = mod(scalarIndex, 4.0);
  vec2 uv = (vec2(mod(texelIndex, smplPoseDirectionsSize.x), floor(texelIndex / smplPoseDirectionsSize.x)) + 0.5) / smplPoseDirectionsSize;
  vec4 value = texture(smplPoseDirections, uv);
  if (component < 0.5) return value.r;
  if (component < 1.5) return value.g;
  if (component < 2.5) return value.b;
  return value.a;
}

mat4 smplSkinMatrix() {
  return smplJointMatrices[0] * smplWeight0.x + smplJointMatrices[1] * smplWeight0.y + smplJointMatrices[2] * smplWeight0.z + smplJointMatrices[3] * smplWeight0.w
    + smplJointMatrices[4] * smplWeight1.x + smplJointMatrices[5] * smplWeight1.y + smplJointMatrices[6] * smplWeight1.z + smplJointMatrices[7] * smplWeight1.w
    + smplJointMatrices[8] * smplWeight2.x + smplJointMatrices[9] * smplWeight2.y + smplJointMatrices[10] * smplWeight2.z + smplJointMatrices[11] * smplWeight2.w
    + smplJointMatrices[12] * smplWeight3.x + smplJointMatrices[13] * smplWeight3.y + smplJointMatrices[14] * smplWeight3.z + smplJointMatrices[15] * smplWeight3.w
    + smplJointMatrices[16] * smplWeight4.x + smplJointMatrices[17] * smplWeight4.y + smplJointMatrices[18] * smplWeight4.z + smplJointMatrices[19] * smplWeight4.w
    + smplJointMatrices[20] * smplWeight5.x + smplJointMatrices[21] * smplWeight5.y + smplJointMatrices[22] * smplWeight5.z + smplJointMatrices[23] * smplWeight5.w;
}
`);
    shader.vertexShader = shader.vertexShader.replace('#include <beginnormal_vertex>', `
mat4 smplNormalSkinMatrix = smplSkinMatrix();
vec3 smplSourceNormal = vec3(normal.x, -normal.y, -normal.z);
vec3 smplNormal = normalize(mat3(smplNormalSkinMatrix) * smplSourceNormal);
vec3 objectNormal = vec3(smplNormal.x, -smplNormal.y, -smplNormal.z);`);
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', `
vec3 smplVPosed = vec3(position.x, -position.y, -position.z);
for (int feature = 0; feature < 207; feature++) {
  float offset = float(feature) * smplCoordinateCount + smplVertexIndex * 3.0;
  float coefficient = smplPoseFeatures[feature];
  smplVPosed.x += coefficient * smplPoseDirection(offset);
  smplVPosed.y += coefficient * smplPoseDirection(offset + 1.0);
  smplVPosed.z += coefficient * smplPoseDirection(offset + 2.0);
}
vec3 smplSourcePosition = (smplSkinMatrix() * vec4(smplVPosed, 1.0)).xyz + smplTranslation;
vec3 transformed = vec3(smplSourcePosition.x, -smplSourcePosition.y, -smplSourcePosition.z);`);
  };
  material.userData.smplUniforms = uniforms;
  return material;
}
function prepareRacketObject(source) {
  const object = source.clone(true);
  object.traverse(child => {
    if (!child.isMesh) return;
    child.castShadow = true;
    child.receiveShadow = true;
    child.geometry = child.geometry.clone();
    child.geometry.translate(-RACKET_PIVOT.x, -RACKET_PIVOT.y, -RACKET_PIVOT.z);
    child.geometry.scale(RACKET_SCALE, RACKET_SCALE, RACKET_SCALE);
    child.geometry.translate(RACKET_OFFSET.x, RACKET_OFFSET.y, RACKET_OFFSET.z);
  });
  return object;
}
function loadRacketObject() {
  if (!racketObjectPromise) {
    // 沿用 GLB 內的材質與貼圖（拍框/拍桿、握把、球線、線孔），只補上雙面繪製
    racketObjectPromise = new GLTFLoader().loadAsync(RACKET_GLB_URL).then(gltf => {
      gltf.scene.traverse(child => {
        if (!child.isMesh) return;
        for (const material of [].concat(child.material)) material.side = THREE.DoubleSide;
      });
      return gltf.scene;
    });
  }
  return racketObjectPromise;
}
// 各球員目前的頭部姿勢（three 座標），key 是 player_index，給第一人稱鏡頭讀。
// 每格都會更新，放模組層級的 Map 而不是 store，免得每格觸發 React 重繪
const headPoseByPlayerIndex = new Map();
// 眼睛相對於 SMPL Head 關節的位置（SMPL 靜止姿勢的軸：+y 朝上、+z 朝臉的前方）
const EYE_OFFSET = new THREE.Vector3(0, 0.07, 0.09);
const SMPL_FORWARD = new THREE.Vector3(0, 0, 1);
// SMPL 原始座標轉 three：y、z 取反，和 sourceToThreePositions 一致
function sourceHeadPoseToThree(headPose) {
  if (!headPose?.position || !headPose?.rotation) return null;
  const r = headPose.rotation;
  const rotation = new THREE.Matrix3().set(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]);
  const eye = EYE_OFFSET.clone().applyMatrix3(rotation);
  const forward = SMPL_FORWARD.clone().applyMatrix3(rotation);
  const [x, y, z] = headPose.position;
  return {
    eye: new THREE.Vector3(x + eye.x, -(y + eye.y), -(z + eye.z)),
    forward: new THREE.Vector3(forward.x, -forward.y, -forward.z).normalize()
  };
}
function SmplForwardAvatar({
  playerReplay
}) {
  const currentFrame = useAppStore(s => s.currentFrame);
  const setPlayerKeypoints = useAppStore(s => s.setPlayerKeypoints);
  const keypointsKey = playerReplay.id;
  const playerIndex = playerReplay.player_index;
  // 第一人稱看的就是這位球員時，鏡頭在他頭裡面，把身體藏起來才不會擋住視線
  const isFirstPerson = useAppStore(s => s.firstPersonTarget === `player-${playerReplay.player_index}`);
  const publishedKeypointsRef = useRef(null);
  const handPointsRef = useRef(null);
  const racketRef = useRef(null);
  const workerRef = useRef(null);
  const requestIdRef = useRef(0);
  const lastSentFrameRef = useRef(null);
  const [model, setModel] = useState(null);
  const [vShaped, setVShaped] = useState(null);
  const [racketObject, setRacketObject] = useState(null);
  const [ready, setReady] = useState(false);
  const [hasAppliedFrame, setHasAppliedFrame] = useState(false);
  const [failed, setFailed] = useState('');

  useEffect(() => {
    let cancelled = false;
    setModel(null);
    setReady(false);
    setHasAppliedFrame(false);
    setFailed('');
    lastSentFrameRef.current = null;
    setVShaped(null);
    (async () => {
      try {
        const loaded = await loadSmplForwardModel(playerReplay?.smpl_forward_model);
        if (!cancelled) setModel(loaded);
      } catch (err) {
        console.warn('SMPL forward assets unavailable:', err);
        if (!cancelled) setFailed(String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [playerReplay?.smpl_forward_model]);
  useEffect(() => {
    lastSentFrameRef.current = null;
    requestIdRef.current += 1;
    setHasAppliedFrame(false);
    handPointsRef.current = null;
    if (racketRef.current) racketRef.current.visible = false;
  }, [playerReplay?.start_frame, playerReplay?.frame_count]);
  useEffect(() => {
    let cancelled = false;
    setRacketObject(null);
    loadRacketObject().then(object => {
      if (!cancelled) setRacketObject(prepareRacketObject(object));
    }).catch(err => {
      console.warn('Racket model unavailable:', err);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const geometry = useMemo(() => {
    if (!model?.shared?.arrays?.v_template?.length || !vShaped?.length) return null;
    const geom = new THREE.BufferGeometry();
    geom.setIndex(new THREE.BufferAttribute(model.shared.arrays.faces, 1));
    geom.setAttribute('position', new THREE.BufferAttribute(sourceToThreePositions(vShaped), 3));
    const vertexCount = model.shared.meta.vertexCount;
    const vertexIndices = new Float32Array(vertexCount);
    for (let vertex = 0; vertex < vertexCount; vertex++) vertexIndices[vertex] = vertex;
    geom.setAttribute('smplVertexIndex', new THREE.BufferAttribute(vertexIndices, 1));
    for (let group = 0; group < 6; group++) {
      const weights = new Float32Array(vertexCount * 4);
      for (let vertex = 0; vertex < vertexCount; vertex++) {
        weights.set(model.shared.arrays.lbs_weights.subarray(vertex * SMPL_JOINT_COUNT + group * 4, vertex * SMPL_JOINT_COUNT + group * 4 + 4), vertex * 4);
      }
      geom.setAttribute(`smplWeight${group}`, new THREE.BufferAttribute(weights, 4));
    }
    geom.computeVertexNormals();
    return geom;
  }, [model, vShaped]);
  const poseDirections = useMemo(() => model?.shared?.arrays?.posedirs?.length ? createSmplPoseDirectionsTexture(model.shared.arrays.posedirs) : null, [model]);
  useEffect(() => () => poseDirections?.dispose(), [poseDirections]);
  const material = useMemo(() => {
    if (!poseDirections || !model) return null;
    return createSmplMaterial(playerReplay.player_index === 0 ? '#9fb7d9' : '#d6b69c', poseDirections, model.shared.meta.vertexCount);
  }, [model, playerReplay.player_index, poseDirections]);
  useEffect(() => () => material?.dispose(), [material]);
  useEffect(() => {
    if (!model || !material) return undefined;
    const worker = new Worker(new URL('../workers/smplForwardWorker.js', import.meta.url), {
      type: 'module'
    });
    workerRef.current = worker;
    setReady(false);
    worker.onmessage = event => {
      const message = event.data;
      if (message.type === 'ready') {
        setVShaped(message.vShaped);
        setReady(true);
        return;
      }
      if (message.type !== 'frame') return;
      if (message.requestId === requestIdRef.current) {
        const uniforms = material.userData.smplUniforms;
        for (let joint = 0; joint < SMPL_JOINT_COUNT; joint++) {
          uniforms.smplJointMatrices.value[joint].fromArray(message.jointMatrices, joint * 16).transpose();
        }
        uniforms.smplPoseFeatures.value.set(message.poseFeature);
        uniforms.smplTranslation.value.fromArray(message.trans || [0, 0, 0]);
        handPointsRef.current = message.handPoints || null;
        const headPose = sourceHeadPoseToThree(message.headPose);
        if (headPose) headPoseByPlayerIndex.set(playerIndex, headPose);
        setHasAppliedFrame(true);
        if (racketRef.current && Array.isArray(message.racketMatrix)) {
          racketRef.current.visible = true;
          racketRef.current.matrix.fromArray(message.racketMatrix).transpose();
          racketRef.current.matrixWorldNeedsUpdate = true;
        }
      }
    };
    worker.onerror = err => {
      console.warn('SMPL forward worker failed:', err);
      setFailed(String(err.message || err));
    };
    worker.postMessage({
      type: 'init',
      vertexCount: model.shared.meta.vertexCount,
      jointCount: model.shared.meta.jointCount,
      shapeCount: model.shared.meta.shapeCount || 10,
      beta: playerReplay.beta || new Array(10).fill(0),
      shared: {
        parents: model.shared.arrays.parents,
        v_template: model.shared.arrays.v_template,
        shapedirs: model.shared.arrays.shapedirs,
        J_regressor: model.shared.arrays.J_regressor
      },
      player: {}
    });
    return () => {
      worker.terminate();
      workerRef.current = null;
      setReady(false);
    };
  }, [model, material, playerReplay.beta, playerIndex]);
  useEffect(() => () => {
    headPoseByPlayerIndex.delete(playerIndex);
  }, [playerIndex]);

  // 影片面板投影的拍頂、手掌要和 3D 畫面上的一致，只在位置變了才寫回 store。
  // 手掌只在 worker 回覆時換成新陣列，所以比對參照就夠了
  const publishKeypoints = posed => {
    const racketTip = getRacketTipPoint(racketRef.current);
    const hands = posed ? handPointsRef.current : null;
    const published = publishedKeypointsRef.current;
    if (published && isSameRacketTip(racketTip, published.racketTip) && hands === published.hands) return;
    publishedKeypointsRef.current = {
      racketTip,
      hands
    };
    setPlayerKeypoints(keypointsKey, racketTip || hands ? {
      racketTip,
      hands
    } : null);
  };
  useEffect(() => () => {
    publishedKeypointsRef.current = null;
    setPlayerKeypoints(keypointsKey, null);
  }, [keypointsKey, setPlayerKeypoints]);
  useFrame(state => {
    if (!ready || !workerRef.current || !geometry) return;
    const poseFrame = getLocalPoseFrame(playerReplay, currentFrame);
    if (!poseFrame || poseFrame.valid === false) {
      if (racketRef.current) racketRef.current.visible = false;
      headPoseByPlayerIndex.delete(playerIndex);
      publishKeypoints(false);
      return;
    }
    publishKeypoints(true);
    if (lastSentFrameRef.current === poseFrame.frame) return;
    lastSentFrameRef.current = poseFrame.frame;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    workerRef.current.postMessage({
      type: 'frame',
      requestId,
      frame: poseFrame.frame,
      global_orient: poseFrame.global_orient,
      body_pose: poseFrame.body_pose,
      trans: poseFrame.trans,
      racket_pose: poseFrame.racket_pose,
      racket_transform: poseFrame.racket_transform,
      racket_frame_offset: poseFrame.racket_frame_offset
    });
  });
  if (failed || !geometry || !material) return null;
  return <group>
      <mesh geometry={geometry} material={material} frustumCulled={false} castShadow receiveShadow visible={hasAppliedFrame && !isFirstPerson} />
      {racketObject && <primitive ref={racketRef} object={racketObject} matrixAutoUpdate={false} visible={false} />}
    </group>;
}
function SmplReplayLayer({
  replayData
}) {
  const showSmplReplay = useAppStore(s => s.showSmplReplay);
  if (!showSmplReplay || !replayData?.players?.length) return null;
  return <group>
      {replayData.players.map(playerReplay => <SmplForwardAvatar key={`${replayData.rally_id ?? replayData.score ?? replayData.start_frame}-${playerReplay.id}`} playerReplay={playerReplay} />)}
    </group>;
}
function CourtRef() {
  const courtWidth = 6.1;
  const courtLength = 13.4;
  const netHeight = 1.55;
  return <group>
      <mesh position={[0, -0.5, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[courtWidth, courtLength]} />
        <meshStandardMaterial color="#166534" />
      </mesh>

      {/* 外框：底線與雙打邊線。WebGL 的線寬固定 1px 看不清楚，和其他線一樣用 4 cm 寬的面，
          線的外緣就是場地邊界 */}
      {[1, -1].map(side => <mesh key={`end${side}`} position={[0, -0.49, side * (courtLength / 2 - 0.02)]} rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[courtWidth, 0.04]} />
          <meshBasicMaterial color="white" />
        </mesh>)}
      {[1, -1].map(side => <mesh key={`side${side}`} position={[side * (courtWidth / 2 - 0.02), -0.49, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[0.04, courtLength]} />
          <meshBasicMaterial color="white" />
        </mesh>)}

      <mesh position={[0, -0.49, 1.98]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[courtWidth, 0.04]} />
        <meshBasicMaterial color="white" />
      </mesh>

      <mesh position={[0, -0.49, -1.98]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[courtWidth, 0.04]} />
        <meshBasicMaterial color="white" />
      </mesh>

      <mesh position={[0, -0.49, courtLength / 2 - 0.76]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[courtWidth, 0.04]} />
        <meshBasicMaterial color="white" />
      </mesh>

      <mesh position={[0, -0.49, -(courtLength / 2 - 0.76)]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[courtWidth, 0.04]} />
        <meshBasicMaterial color="white" />
      </mesh>

      <mesh position={[courtWidth / 2 - 0.46, -0.49, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[0.04, courtLength]} />
        <meshBasicMaterial color="white" />
      </mesh>

      <mesh position={[-(courtWidth / 2 - 0.46), -0.49, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[0.04, courtLength]} />
        <meshBasicMaterial color="white" />
      </mesh>

      {/* 中線：前發球線到底線，分開左右發球區 */}
      {[1, -1].map(side => <mesh key={side} position={[0, -0.49, side * (1.98 + courtLength / 2) / 2]} rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[0.04, courtLength / 2 - 1.98]} />
          <meshBasicMaterial color="white" />
        </mesh>)}

      <NetRef width={courtWidth} postHeight={netHeight} floorY={-0.5} />
    </group>;
}

// 球網規格：網柱立在雙打邊線上、高 1.55 m；網子本身上下 0.76 m，掛在網柱之間，
// 頂端是 75 mm 的白色網帶。網眼實際約 2 cm，畫得太密會糊成一片，這裡用 8 cm 示意
const NET_DEPTH = 0.76;
const NET_TAPE = 0.075;
const NET_MESH = 0.08;
function NetRef({
  width,
  postHeight,
  floorY
}) {
  const top = floorY + postHeight;
  const bottom = top - NET_DEPTH;
  const meshGeometry = useMemo(() => {
    const vertices = [];
    const half = width / 2;
    for (let x = -half; x <= half + 1e-6; x += NET_MESH) vertices.push(x, bottom, 0, x, top - NET_TAPE, 0);
    for (let y = bottom; y <= top - NET_TAPE + 1e-6; y += NET_MESH) vertices.push(-half, y, 0, half, y, 0);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    return geometry;
  }, [width, top, bottom]);
  useEffect(() => () => meshGeometry.dispose(), [meshGeometry]);
  return <group>
      <lineSegments geometry={meshGeometry}>
        <lineBasicMaterial color="#e5e7eb" opacity={0.45} transparent />
      </lineSegments>

      {/* 白色網帶與底繩 */}
      <mesh position={[0, top - NET_TAPE / 2, 0]}>
        <boxGeometry args={[width, NET_TAPE, 0.012]} />
        <meshStandardMaterial color="#f8fafc" />
      </mesh>
      <mesh position={[0, bottom, 0]} rotation={[0, 0, Math.PI / 2]}>
        <cylinderGeometry args={[0.006, 0.006, width]} />
        <meshStandardMaterial color="#d4d4d8" />
      </mesh>

      {[1, -1].map(side => <mesh key={side} position={[side * width / 2, floorY + postHeight / 2, 0]}>
          <cylinderGeometry args={[0.025, 0.025, postHeight]} />
          <meshStandardMaterial color="#e5e7eb" />
        </mesh>)}
    </group>;
}
function CameraMarker({
  cameraConfig
}) {
  const activeCameraId = useAppStore(s => s.activeCameraId);
  const setActiveCameraFromScene = useAppStore(s => s.setActiveCameraFromScene);
  const isActive = activeCameraId === cameraConfig.id;
  const position = cameraConfig.position || [0, 2, 0];
  const target = cameraConfig.target || [0, 0, 0];
  const direction = useMemo(() => {
    const from = new THREE.Vector3(...position);
    const to = new THREE.Vector3(...target);
    return to.sub(from).normalize();
  }, [position, target]);
  const label = cameraConfig.index ?? cameraConfig.id.replace('cam', '');
  return <group position={position}>
      <mesh onClick={e => {
      e.stopPropagation();
      setActiveCameraFromScene(cameraConfig.id);
    }}>
        <sphereGeometry args={[isActive ? 0.09 : 0.07, 12, 12]} />
        <meshStandardMaterial color={isActive ? '#facc15' : '#38bdf8'} emissive={isActive ? '#f59e0b' : '#0369a1'} emissiveIntensity={isActive ? 0.9 : 0.35} />
      </mesh>

      <arrowHelper args={[direction, new THREE.Vector3(0, 0, 0), 0.38, isActive ? '#facc15' : '#38bdf8', 0.11, 0.06]} />

      {/* drei defaults Html to a z-index near 2^24, which would paint the
          camera icons over the scene toolbar (z-20) and the dataset dialogs
          (z-100 and up). Keep the whole range under those while still letting
          drei sort the markers among themselves by depth. */}
      <Html center distanceFactor={12} position={[0, 0.22, 0]} zIndexRange={[10, 0]}>
        <button type="button" onClick={e => {
        e.stopPropagation();
        setActiveCameraFromScene(cameraConfig.id);
      }} className={`camera-marker-button ${isActive ? 'active' : ''}`} title={`${cameraConfig.label} / ${cameraConfig.description || ''}`}>
          📷 {label}
        </button>
      </Html>
    </group>;
}
function RealCameraMarkers() {
  const cameras = useAppStore(s => s.cameras) || [];
  const playing = useAppStore(s => s.playing);
  const firstPerson = useAppStore(s => s.firstPersonTarget !== null);
  if (playing || firstPerson) return null;
  return <group>
      {cameras.filter(camera => camera.enabled !== false).map(camera => <CameraMarker key={camera.id} cameraConfig={camera} />)}
    </group>;
}
function SceneCameraController() {
  const sceneCameraTargetId = useAppStore(s => s.sceneCameraTargetId);
  const cameras = useAppStore(s => s.cameras) || [];
  const {
    camera,
    controls
  } = useThree();
  const targetPositionRef = useRef(null);
  const targetLookAtRef = useRef(null);
  useEffect(() => {
    const config = cameras.find(item => item.id === sceneCameraTargetId);
    if (!config || !config.position || !config.target) return;
    const basePosition = new THREE.Vector3(...config.position);
    const lookAt = new THREE.Vector3(...config.target);
    const outward = basePosition.clone().sub(lookAt).normalize();
    const finalPosition = basePosition.clone().add(outward.multiplyScalar(1.8));
    finalPosition.y += 0.6;
    targetPositionRef.current = finalPosition;
    targetLookAtRef.current = lookAt;
  }, [sceneCameraTargetId, cameras]);
  useFrame(() => {
    const targetPosition = targetPositionRef.current;
    const targetLookAt = targetLookAtRef.current;
    if (!targetPosition || !targetLookAt) return;
    camera.position.lerp(targetPosition, 0.08);
    if (controls?.target) {
      controls.target.lerp(targetLookAt, 0.08);
      controls.update();
    } else {
      camera.lookAt(targetLookAt);
    }
    if (camera.position.distanceTo(targetPosition) < 0.03) {
      targetPositionRef.current = null;
      targetLookAtRef.current = null;
    }
  });
  return null;
}
function CursorZoomControls({
  minDistance = 1.8,
  maxDistance = 45,
  zoomSpeed = 0.14,
  targetFollow = 0.35,
  enabled = true
}) {
  const {
    camera,
    gl,
    controls
  } = useThree();
  const raycasterRef = useRef(new THREE.Raycaster());
  const mouseRef = useRef(new THREE.Vector2());
  const groundPlaneRef = useRef(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0));
  const hitPointRef = useRef(new THREE.Vector3());
  const directionRef = useRef(new THREE.Vector3());
  const nextCameraPositionRef = useRef(new THREE.Vector3());
  useEffect(() => {
    const dom = gl.domElement;
    if (!dom || !enabled) return;
    const handleWheel = e => {
      e.preventDefault();
      e.stopPropagation();
      const rect = dom.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      mouseRef.current.x = (e.clientX - rect.left) / rect.width * 2 - 1;
      mouseRef.current.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      const raycaster = raycasterRef.current;
      raycaster.setFromCamera(mouseRef.current, camera);
      const hitPoint = hitPointRef.current;
      const hasGroundHit = raycaster.ray.intersectPlane(groundPlaneRef.current, hitPoint);
      const zoomCenter = hasGroundHit && Number.isFinite(hitPoint.x) && Number.isFinite(hitPoint.y) && Number.isFinite(hitPoint.z) ? hitPoint : controls?.target || new THREE.Vector3(0, 0, 0);
      const currentDistance = camera.position.distanceTo(zoomCenter);
      const zoomIn = e.deltaY < 0;
      const nextDistance = THREE.MathUtils.clamp(currentDistance * (zoomIn ? 1 - zoomSpeed : 1 + zoomSpeed), minDistance, maxDistance);
      directionRef.current.copy(camera.position).sub(zoomCenter).normalize();
      nextCameraPositionRef.current.copy(zoomCenter).add(directionRef.current.multiplyScalar(nextDistance));
      camera.position.copy(nextCameraPositionRef.current);
      if (controls?.target) {
        controls.target.lerp(zoomCenter, zoomIn ? targetFollow : targetFollow * 0.5);
        controls.update();
      } else {
        camera.lookAt(zoomCenter);
      }
    };
    dom.addEventListener('wheel', handleWheel, {
      passive: false
    });
    return () => {
      dom.removeEventListener('wheel', handleWheel);
    };
  }, [camera, gl, controls, minDistance, maxDistance, zoomSpeed, targetFollow, enabled]);
  return null;
}
// 第一人稱：鏡頭放在選定球員的眼睛朝頭部面向看，或放在羽球上朝飛行方向看。
// 上方固定用世界的 +y，不跟著側傾，畫面才不會晃；仰俯角限制在 ±80°，
// 高遠球幾乎垂直落下時鏡頭才不會繞著 +y 亂轉。離開時還原進入前的環繞視角
const FIRST_PERSON_FOV = 75;
const FIRST_PERSON_NEAR = 0.03;
const FIRST_PERSON_MAX_PITCH = THREE.MathUtils.degToRad(80);
// 平滑速率（每秒），Infinity 表示直接貼齊。頭部朝向逐格會抖，位置與方向都平滑；
// 羽球殺球時一格就超過 1 m，位置平滑會讓鏡頭落後在球後面，所以只平滑方向，
// 擊球時鏡頭會轉過去，而不是一格就翻 180°
const FIRST_PERSON_RATES = {
  player: {
    position: 20,
    direction: 8
  },
  shuttle: {
    position: Infinity,
    direction: 10
  }
};
// 羽球目前的位置與飛行方向（three 座標），由 AnimatedTrajectory 每格更新
const shuttlePoseRef = {
  current: null
};
function firstPersonPose(target) {
  if (target === 'shuttle') return shuttlePoseRef.current;
  const match = /^player-(\d+)$/.exec(target || '');
  return match ? headPoseByPlayerIndex.get(Number(match[1])) : null;
}
function smoothingFactor(rate, dt) {
  return rate === Infinity ? 1 : 1 - Math.exp(-rate * dt);
}
const _turn = new THREE.Quaternion();
const _identity = new THREE.Quaternion();
function turnTowards(current, target, t) {
  // 用旋轉內插而不是向量 lerp：擊球時方向幾乎反過來，lerp 會經過零向量
  _turn.setFromUnitVectors(current, target);
  current.applyQuaternion(_identity.clone().slerp(_turn, t)).normalize();
}
function clampPitch(forward, headingRef) {
  const horizontal = Math.hypot(forward.x, forward.z);
  if (horizontal > 1e-3) headingRef.set(forward.x / horizontal, 0, forward.z / horizontal);
  const pitch = THREE.MathUtils.clamp(Math.atan2(forward.y, horizontal), -FIRST_PERSON_MAX_PITCH, FIRST_PERSON_MAX_PITCH);
  return forward.copy(headingRef).multiplyScalar(Math.cos(pitch)).setY(Math.sin(pitch));
}
function FirstPersonCameraRig() {
  const firstPersonTarget = useAppStore(s => s.firstPersonTarget);
  const {
    camera,
    controls
  } = useThree();
  const savedViewRef = useRef(null);
  const smoothedRef = useRef(null);
  const lookAtRef = useRef(new THREE.Vector3());
  const viewDirectionRef = useRef(new THREE.Vector3());
  const headingRef = useRef(new THREE.Vector3(0, 0, -1));
  const active = firstPersonTarget !== null;
  useEffect(() => {
    if (!active) return undefined;
    savedViewRef.current = {
      position: camera.position.clone(),
      target: controls?.target ? controls.target.clone() : null,
      up: camera.up.clone(),
      fov: camera.fov,
      near: camera.near
    };
    camera.fov = FIRST_PERSON_FOV;
    camera.near = FIRST_PERSON_NEAR;
    camera.up.set(0, 1, 0);
    camera.updateProjectionMatrix();
    return () => {
      const saved = savedViewRef.current;
      savedViewRef.current = null;
      smoothedRef.current = null;
      if (!saved) return;
      camera.position.copy(saved.position);
      camera.up.copy(saved.up);
      camera.fov = saved.fov;
      camera.near = saved.near;
      camera.updateProjectionMatrix();
      if (controls?.target && saved.target) {
        controls.target.copy(saved.target);
        controls.update();
      } else if (saved.target) {
        camera.lookAt(saved.target);
      }
    };
    // controls 由 OrbitControls 的 enabled 切換時不會換物件，這裡只在進出第一人稱時執行
  }, [active, camera, controls]);
  useEffect(() => {
    // 換對象時直接跳過去，不要從上一個位置慢慢滑過來
    smoothedRef.current = null;
  }, [firstPersonTarget]);
  useFrame((_, delta) => {
    if (!active) return;
    const pose = firstPersonPose(firstPersonTarget);
    if (!pose) return;
    const rates = firstPersonTarget === 'shuttle' ? FIRST_PERSON_RATES.shuttle : FIRST_PERSON_RATES.player;
    let smoothed = smoothedRef.current;
    if (!smoothed) {
      smoothed = {
        eye: pose.eye.clone(),
        forward: pose.forward.clone()
      };
      smoothedRef.current = smoothed;
    } else {
      const dt = Math.min(delta, 0.1);
      smoothed.eye.lerp(pose.eye, smoothingFactor(rates.position, dt));
      turnTowards(smoothed.forward, pose.forward, smoothingFactor(rates.direction, dt));
    }
    const viewDirection = clampPitch(viewDirectionRef.current.copy(smoothed.forward), headingRef.current);
    camera.position.copy(smoothed.eye);
    camera.lookAt(lookAtRef.current.copy(smoothed.eye).add(viewDirection));
  });
  return null;
}
function playerLabel(player) {
  return player.name || `球員 ${player.player_index + 1}`;
}
function FirstPersonPicker({
  players,
  hasShuttle
}) {
  const firstPersonTarget = useAppStore(s => s.firstPersonTarget);
  const setFirstPersonTarget = useAppStore(s => s.setFirstPersonTarget);
  useEffect(() => {
    if (firstPersonTarget === null) return undefined;
    const handleKey = e => {
      if (e.key === 'Escape') setFirstPersonTarget(null);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [firstPersonTarget, setFirstPersonTarget]);
  const options = [...players].sort((first, second) => first.player_index - second.player_index).map(player => ({
    target: `player-${player.player_index}`,
    label: playerLabel(player),
    title: `從${playerLabel(player)}的眼睛看`
  }));
  if (hasShuttle) options.push({
    target: 'shuttle',
    label: '羽球',
    title: '從羽球上朝飛行方向看'
  });
  if (!options.length) return null;
  return <div className="flex items-center bg-zinc-900/80 border border-zinc-800 rounded shadow backdrop-blur-md overflow-hidden text-xs">
      <span className="px-2.5 py-1.5 text-zinc-400">第一人稱</span>
      {options.map(option => {
      const isActive = firstPersonTarget === option.target;
      return <button key={option.target} type="button" onClick={() => setFirstPersonTarget(isActive ? null : option.target)} className={`max-w-[8rem] truncate px-3 py-1.5 font-semibold border-l border-zinc-800 ${isActive ? 'bg-amber-900/40 text-amber-200' : 'text-zinc-300'}`} title={isActive ? '回到一般視角（Esc）' : option.title}>
            {option.label}
          </button>;
    })}
    </div>;
}

// 只在 Rally 有比分資料時顯示，播放到該球結束才更新分數。
function MatchScoreboard() {
  const rallies = useAppStore(s => s.rallies);
  const frame = useAppStore(s => s.currentFrame);
  const score = useMemo(() => scoreAtFrame(rallies, frame), [rallies, frame]);
  if (!score) return null;
  return <div className="absolute top-11 left-2 z-20 pointer-events-none select-none rounded border border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur-md">
      <div className="text-zinc-400 mb-1">第 {score.gameIndex} 局</div>
      <table className="text-xs tabular-nums"><tbody>
        {score.teams.map(team => <tr key={team.team}>
          <td className="max-w-[10rem] truncate pr-3 text-zinc-300">{team.name}</td>
          <td className="pr-2 text-zinc-500 text-right">{team.games}</td>
          <td className="text-zinc-100 text-right font-semibold">{team.points}</td>
        </tr>)}
      </tbody></table>
    </div>;
}

const replayRequests = new WeakMap();
function loadReplay(segments, matchId, segment) {
  let requests = replayRequests.get(segments);
  if (!requests) {
    requests = new Map();
    replayRequests.set(segments, requests);
  }
  const key = [matchId,segment.id,segment.start_frame,segment.end_frame].join(':');
  if (!requests.has(key)) {
    const request = import('../api.js').then(({api}) =>
      api.getSmplReplay(matchId, segment.start_frame, segment.end_frame)
    ).catch(error => {
      if (requests.get(key) === request) requests.delete(key);
      throw error;
    });
    requests.set(key,request);
    if (requests.size > 3) requests.delete(requests.keys().next().value);
  }
  return requests.get(key);
}

export default function Scene3D() {
  const matchId = useAppStore(s => s.matchId);
  const currentFrame = useAppStore(s => s.currentFrame);
  const activeCameraId = useAppStore(s => s.activeCameraId);
  const cameras = useAppStore(s => s.cameras) || [];
  const replaySegments = useAppStore(s => s.replaySegments) || [];
  const activeReplaySegmentId = useAppStore(s => s.activeReplaySegmentId);
  const setActiveReplaySegment = useAppStore(s => s.setActiveReplaySegment);
  const showSmplReplay = useAppStore(s => s.showSmplReplay);
  const toggleSmplReplay = useAppStore(s => s.toggleSmplReplay);
  const smplReplayBySegmentId = useAppStore(s => s.smplReplayBySegmentId);
  const setSmplReplayData = useAppStore(s => s.setSmplReplayData);
  const showPairwiseTrajectory = useAppStore(s => s.showPairwiseTrajectory);
  const toggleShowPairwiseTrajectory = useAppStore(s => s.toggleShowPairwiseTrajectory);
  const firstPerson = useAppStore(s => s.firstPersonTarget !== null);
  const activeCamera = cameras.find(camera => camera.id === activeCameraId);
  const activeReplayIndex = replaySegments.findIndex(item => item.id === activeReplaySegmentId);
  const [smplReplayStatus, setSmplReplayStatus] = useState('idle');
  const {
    points,
    pairwisePoints,
    pairwiseStatus,
    startFrame: rangeStartFrame,
    endFrame: rangeEndFrame
  } = useRallyBallData();
  const activeReplaySegment = activeReplayIndex >= 0 ? replaySegments[activeReplayIndex] : null;
  const replayData = activeReplaySegmentId ? smplReplayBySegmentId.get(activeReplaySegmentId) : null;
  useEffect(() => {
    if (!replaySegments.length) return;
    if (activeReplaySegment && currentFrame >= activeReplaySegment.start_frame && currentFrame <= activeReplaySegment.end_frame) {
      return;
    }
    const sortedSegments = [...replaySegments].sort((first, second) => first.start_frame - second.start_frame);
    const segment = sortedSegments.find(item => currentFrame <= item.end_frame);
    if (segment && segment.id !== activeReplaySegmentId) {
      setActiveReplaySegment(segment.id);
    }
  }, [currentFrame, replaySegments, activeReplaySegment, activeReplaySegmentId, setActiveReplaySegment]);
  useEffect(() => {
    if (!showSmplReplay || matchId == null || !activeReplaySegment || smplReplayBySegmentId.has(activeReplaySegment.id)) return;
    let cancelled = false;
    setSmplReplayStatus('loading');
    (async () => {
      try {
        const data = await loadReplay(replaySegments,matchId,activeReplaySegment);
        if (cancelled) return;
        setSmplReplayData(activeReplaySegment.id, data);
        setSmplReplayStatus(data?.players?.length ? 'ready' : 'empty');
      } catch (error) {
        if (cancelled) return;
        console.warn('SMPL replay unavailable:', error);
        setSmplReplayData(activeReplaySegment.id, {
          players: [],
          error: String(error)
        });
        setSmplReplayStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeReplaySegment, matchId, smplReplayBySegmentId, setSmplReplayData, replaySegments, showSmplReplay]);
  useEffect(() => {
    if (!showSmplReplay || matchId == null || !activeReplaySegment || !replayData?.players?.length) return;
    const next = replaySegments.filter(s => s.start_frame > activeReplaySegment.start_frame)
      .sort((a,b) => a.start_frame-b.start_frame)[0];
    if (!next || smplReplayBySegmentId.has(next.id)) return;
    const timer = setTimeout(() => {
      if (!document.hidden) loadReplay(replaySegments,matchId,next).catch(() => {});
    },650);
    return () => clearTimeout(timer);
  },[showSmplReplay,matchId,activeReplaySegment,replayData,replaySegments,smplReplayBySegmentId]);

  // Only surface the replay state while it is not simply working, so the
  // toolbar stays quiet in the normal case.
  const smplReplayNote = {
    loading: '載入中',
    empty: '無資料',
    error: '載入失敗'
  }[smplReplayStatus] || '';
  return <div className="w-full h-full relative bg-zinc-950 overflow-hidden">
      {/* Keep only task-specific controls here; camera/status badges were removed to reduce visual clutter. */}
      <div className="absolute top-2 right-2 bottom-2 z-20 flex items-start justify-end gap-2 pointer-events-none">
        <div className="pointer-events-auto flex flex-col items-end gap-1.5 max-h-full min-h-0">
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <FirstPersonPicker players={showSmplReplay ? replayData?.players || [] : []} hasShuttle={points?.length > 0} />
            {/* Every toggle lives in one pill; first:border-l-0 keeps the
                divider correct no matter which of them actually render. */}
            <div className="flex items-center bg-zinc-900/80 border border-zinc-800 rounded shadow backdrop-blur-md overflow-hidden text-xs">
              <button type="button" onClick={toggleShowPairwiseTrajectory} className={`px-3 py-1.5 font-semibold border-l border-zinc-800 first:border-l-0 ${showPairwiseTrajectory ? 'bg-rose-900/40 text-rose-200' : 'text-zinc-300'}`} title={'畫出每格用各相機 2D 標註兩兩重建、取中位數的 3D 位置（紅線），' + '可和灰色的 ball_traj 比對。只畫至少 2 組相機、且位置在球場範圍內的格子，' + '也就是擊球偵測實際用的那批點。'}>
                2D 重建軌跡 {showPairwiseTrajectory ? '開' : '關'}
                {showPairwiseTrajectory && pairwiseStatus === 'loading' && ' · 載入中'}
                {showPairwiseTrajectory && pairwiseStatus === 'error' && ' · 載入失敗'}
                {showPairwiseTrajectory && pairwiseStatus === 'ready' && !pairwisePoints.length && ' · 無資料'}
              </button>

            </div>
          </div>


        </div>
      </div>

      <MatchScoreboard />

      <Canvas camera={{
      position: [8, 5, 8],
      fov: 55
    }}>
        <ambientLight intensity={0.5} />
        <directionalLight position={[10, 20, 10]} intensity={1.5} castShadow />

        <CourtRef />
        <RealCameraMarkers />
        <SmplReplayLayer replayData={replayData} />
        <AnimatedTrajectory points={points} />
        <Trajectory3DPreview />
        {showPairwiseTrajectory && <PairwiseTrajectory points={pairwisePoints} />}
        <RefitPointsLayer points={pairwisePoints} />
        <PlaybackController />

        <OrbitControls makeDefault target={[0, 0, 0]} enabled={!firstPerson} enableZoom={false} enablePan enableRotate enableDamping dampingFactor={0.08} mouseButtons={{
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.PAN
      }} />

        <CursorZoomControls enabled={!firstPerson} />

        <SceneCameraController />
        <FirstPersonCameraRig />
      </Canvas>
    </div>;
}
