import React, { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'

import { useAppStore } from '../store.js'
import { project3DToImage } from '../utils/cameraProjection.js'
import {
  BLEND_HALF_WIDTH,
  FLOOR_Y,
  GAIN_SAMPLE_POINTS,
  buildVirtualCamera,
  cameraCenter,
  cameraSide,
  floorColor,
  computeGains,
  pickBillboardCamera,
  playerPoseAtFrame,
  splitExtrinsic,
} from '../utils/fullCourtStitch.js'


/*
 * 全場組合畫面：兩台相機合成一張「從兩台中間看過去」的畫面，同步播放。
 * 幾何說明見 utils/fullCourtStitch.js。
 *
 * 第一台的 <video> 是 VideoPanel 原本那支（播放時鐘，畫面上藏起來只拿來取樣）；
 * 第二台在這裡另開一支跟著時鐘走。
 */

// 播放中第二台離目標時間超過這麼多秒才 seek（約 3 格）；停著時每次拖動都對齊
const FOLLOW_TOLERANCE_PLAYING = 0.06
const FOLLOW_TOLERANCE_PAUSED = 0.015

const MAX_BILLBOARDS = 6

// 球員直立面：半寬、離地高度（公尺）；球：半寬（正方形）
const PLAYER_HALF_WIDTH = 0.75
const PLAYER_HEIGHT = 2.3
const BALL_HALF_WIDTH = 0.3

// 亮度對齊：取樣用的縮圖寬度、多久重算一次、新值的權重
const GAIN_SAMPLE_WIDTH = 240
const GAIN_INTERVAL_MS = 1000
const GAIN_SMOOTHING = 0.3

// 背景板（沒有球員的地板，見 BACKGROUND_FRAGMENT_SHADER）：解析度與每格更新的比例
const BACKGROUND_WIDTH = 960
const BACKGROUND_ALPHA = 0.08
// 背景板裡當成球員、不更新的範圍（直立面半寬的倍數）：大一點比較不會把
// 揮拍的手吃進背景，小一點未知的區域少
const BACKGROUND_MASK_SCALE = 1.0
// 背景板還不知道的地方往外找已知地板：每步幾個背景板像素、最多幾步
const INPAINT_STEP_PX = 4
const INPAINT_STEPS = 32
// 一進入就先用這個 rally 裡前後幾個時間點（秒）的畫面建背景板，不必等播放
const PRIME_OFFSETS_SEC = [-1, 1, -2, 2, -3, 3, -4.5, 4.5, -6, 6]
const PRIME_SEEK_TIMEOUT_MS = 4000

const VERTEX_SHADER = `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`

// 球員 / 球的直立面（uBBa：x, z, 半寬, 取樣相機；uBBb：上緣 y, 下緣 y, 有沒有用, 懸空）
// 與「相機到某點的視線有沒有穿過站著的球員」，合成與背景板共用
const OCCLUSION_GLSL = `
uniform vec4 uBBa[${MAX_BILLBOARDS}];
uniform vec4 uBBb[${MAX_BILLBOARDS}];

// 球員身體的範圍當成一個直立的盒子（半寬 × scale），視線段在 0~98% 之間
// 穿過盒子就算被擋住（終點本身在盒子裡不算）
bool occludedByPlayer(vec3 cameraCenter, vec3 p, float scale) {
  vec3 segment = p - cameraCenter;
  for (int i = 0; i < ${MAX_BILLBOARDS}; i++) {
    vec4 a = uBBa[i];
    vec4 b = uBBb[i];
    if (b.z < 0.5 || b.w > 0.5) continue;
    float radius = scale * a.z;
    vec3 boxMin = vec3(a.x - radius, b.x, a.y - radius);
    vec3 boxMax = vec3(a.x + radius, b.y - 0.05, a.y + radius);
    float enter = 0.0;
    float leave = 0.98;
    bool miss = false;
    for (int axis = 0; axis < 3; axis++) {
      float d = segment[axis];
      float o = cameraCenter[axis];
      if (abs(d) < 1e-6) {
        if (o < boxMin[axis] || o > boxMax[axis]) miss = true;
      } else {
        float t0 = (boxMin[axis] - o) / d;
        float t1 = (boxMax[axis] - o) / d;
        enter = max(enter, min(t0, t1));
        leave = min(leave, max(t0, t1));
      }
    }
    if (!miss && enter < leave) return true;
  }
  return false;
}
`

// 背景板：每台相機自己的畫面座標，影片每換一格就往目前畫面靠一點（指數
// 平均），但球員身上的像素不更新。球員一直在動，幾秒後就累積出一張沒有
// 球員的地板；地板被球員擋住、兩台都看不到時拿它來補
const BACKGROUND_FRAGMENT_SHADER = `
precision highp float;
varying vec2 vUv;

uniform sampler2D uLive;
uniform sampler2D uPrevious;
uniform mat3 uR;
uniform vec4 uK;
uniform vec2 uImg;
uniform vec3 uC;
uniform float uAlpha;
uniform float uInit;

${OCCLUSION_GLSL}

// alpha 記這個像素有沒有拍到過沒有球員的畫面：0 表示還不知道（一開始就被
// 球員擋住），合成時不拿來用
void main() {
  vec3 live = texture2D(uLive, vUv).rgb;
  // 這個像素的視線（畸變很小，遮罩用不到那麼準）
  vec2 pixel = vec2(vUv.x * uImg.x, (1.0 - vUv.y) * uImg.y);
  vec3 direction = vec3((pixel.x - uK.z) / uK.x, (pixel.y - uK.w) / uK.y, 1.0) * uR;
  bool player = occludedByPlayer(uC, uC + direction * 60.0, ${BACKGROUND_MASK_SCALE.toFixed(2)});
  if (uInit > 0.5) {
    gl_FragColor = vec4(live, player ? 0.0 : 1.0);
    return;
  }
  vec4 previous = texture2D(uPrevious, vUv);
  if (player) {
    gl_FragColor = previous;
  } else {
    gl_FragColor = vec4(previous.a > 0.5 ? mix(previous.rgb, live, uAlpha) : live, 1.0);
  }
}
`

const FRAGMENT_SHADER = `
precision highp float;

uniform vec2 uOut;
uniform vec3 uVC;
uniform mat3 uVR;
uniform float uVF;
uniform vec2 uVP;

uniform mat3 uR0;
uniform mat3 uR1;
uniform vec3 uT0;
uniform vec3 uT1;
uniform vec4 uK0;
uniform vec4 uK1;
uniform vec4 uDa0;
uniform vec4 uDa1;
uniform float uDb0;
uniform float uDb1;
uniform vec2 uImg0;
uniform vec2 uImg1;
uniform float uSide0;
uniform sampler2D uTex0;
uniform sampler2D uTex1;
uniform float uHas0;
uniform float uHas1;
uniform vec3 uGain0;
uniform vec3 uGain1;
uniform vec3 uC0;
uniform vec3 uC1;
uniform vec3 uFloorColor;
uniform float uHasFloorColor;
uniform sampler2D uBg0;
uniform sampler2D uBg1;
uniform float uHasBg0;
uniform float uHasBg1;
uniform vec2 uBgTexel0;
uniform vec2 uBgTexel1;

uniform float uNetCam;

const float FLOOR_Y = ${FLOOR_Y.toFixed(3)};
const float BLEND = ${BLEND_HALF_WIDTH.toFixed(3)};
const vec3 BOX_MIN = vec3(-16.0, FLOOR_Y - 12.0, -20.0);
const vec3 BOX_MAX = vec3(16.0, FLOOR_Y, 20.0);
const float NET_HALF = 3.05;
const float NET_TOP = FLOOR_Y - 1.55;
const float NET_BOTTOM = FLOOR_Y - 0.79;
const vec3 BACKGROUND = vec3(0.04);

// 投影到真實相機（同 cameraProjection.js 的 project3DToImage），回傳貼圖座標；
// 在相機後面、畸變多項式失效的大角度、或出了畫面就 ok = false
vec2 projectToCamera(vec3 p, mat3 r, vec3 t, vec4 k, vec4 da, float db, vec2 img, out bool ok) {
  vec3 c = r * p + t;
  ok = c.z > 0.0001;
  if (!ok) return vec2(0.0);
  float x = c.x / c.z;
  float y = c.y / c.z;
  ok = abs(x) < 2.0 && abs(y) < 2.0;
  float r2 = x * x + y * y;
  float radial = 1.0 + da.x * r2 + da.y * r2 * r2 + db * r2 * r2 * r2;
  float xd = x * radial + 2.0 * da.z * x * y + da.w * (r2 + 2.0 * x * x);
  float yd = y * radial + da.z * (r2 + 2.0 * y * y) + 2.0 * da.w * x * y;
  vec2 uv = vec2(k.x * xd + k.z, k.y * yd + k.w);
  ok = ok && uv.x >= 1.0 && uv.y >= 1.0 && uv.x <= img.x - 1.0 && uv.y <= img.y - 1.0;
  return vec2(uv.x / img.x, 1.0 - uv.y / img.y);
}

${OCCLUSION_GLSL}

// 背景板這裡還不知道時，往八個方向找最近已知的地板像素，依距離加權混合
// （同一台相機畫面裡的鄰近地板，比單一的地板顏色自然）。都找不到回傳 a = 0
vec4 inpaintBackground(sampler2D background, vec2 uv, vec2 texel) {
  vec3 sum = vec3(0.0);
  float weightSum = 0.0;
  for (int direction = 0; direction < 8; direction++) {
    float angle = float(direction) * 0.7853982;
    vec2 stepSize = vec2(cos(angle), sin(angle)) * texel * ${INPAINT_STEP_PX.toFixed(1)};
    for (int k = 1; k <= ${INPAINT_STEPS}; k++) {
      vec2 q = uv + stepSize * float(k);
      if (q.x < 0.0 || q.y < 0.0 || q.x > 1.0 || q.y > 1.0) break;
      vec4 s = texture2D(background, q);
      if (s.a > 0.5) {
        float weight = 1.0 / float(k);
        sum += s.rgb * weight;
        weightSum += weight;
        break;
      }
    }
  }
  return weightSum > 0.0 ? vec4(sum / weightSum, 1.0) : vec4(0.0);
}

// w0 / w1 是想要的權重，看不到的那台權重歸零；兩台都看不到回傳背景色。
// checkOcclusion：地板 / 牆面的點，被球員擋住的那台也不用（那台在這裡拍到
// 的其實是球員，貼到地板上會多出一個躺著的人）；兩台都被擋住的地板改用
// 背景板（沒有球員的地板），背景板還沒好就填地板顏色
vec3 sampleBlend(vec3 p, float w0, float w1, bool checkOcclusion) {
  bool ok0;
  bool ok1;
  vec2 uv0 = projectToCamera(p, uR0, uT0, uK0, uDa0, uDb0, uImg0, ok0);
  vec2 uv1 = projectToCamera(p, uR1, uT1, uK1, uDa1, uDb1, uImg1, ok1);
  ok0 = ok0 && uHas0 > 0.5;
  ok1 = ok1 && uHas1 > 0.5;
  bool clear0 = ok0;
  bool clear1 = ok1;
  if (checkOcclusion) {
    clear0 = ok0 && !occludedByPlayer(uC0, p, 0.8);
    clear1 = ok1 && !occludedByPlayer(uC1, p, 0.8);
  }
  float want0 = w0;
  if (!clear0) w0 = 0.0;
  if (!clear1) w1 = 0.0;
  if (w0 + w1 < 0.0001) {
    if (clear0) w0 = 1.0;
    else if (clear1) w1 = 1.0;
    else if ((ok0 || ok1) && p.y > FLOOR_Y - 0.01) {
      // 優先用原本該負責這裡的那台的背景板；背景板這裡還不知道（alpha 0）就不用
      vec4 bg0 = ok0 && uHasBg0 > 0.5 ? texture2D(uBg0, uv0) : vec4(0.0);
      vec4 bg1 = ok1 && uHasBg1 > 0.5 ? texture2D(uBg1, uv1) : vec4(0.0);
      bool known0 = bg0.a > 0.5;
      bool known1 = bg1.a > 0.5;
      if (known0 && (want0 >= 0.5 || !known1)) return bg0.rgb * uGain0;
      if (known1) return bg1.rgb * uGain1;
      // 背景板也還不知道：用背景板裡鄰近的地板補
      bool prefer0 = ok0 && uHasBg0 > 0.5 && (want0 >= 0.5 || !(ok1 && uHasBg1 > 0.5));
      if (prefer0) {
        vec4 filled = inpaintBackground(uBg0, uv0, uBgTexel0);
        if (filled.a > 0.5) return filled.rgb * uGain0;
      }
      if (ok1 && uHasBg1 > 0.5) {
        vec4 filled = inpaintBackground(uBg1, uv1, uBgTexel1);
        if (filled.a > 0.5) return filled.rgb * uGain1;
      }
      if (uHasFloorColor > 0.5) return uFloorColor;
      if (ok0) w0 = 1.0;
      else w1 = 1.0;
    }
    else if (ok0) w0 = 1.0;
    else if (ok1) w1 = 1.0;
    else return BACKGROUND;
  }
  vec3 color = vec3(0.0);
  if (w0 > 0.0) color += w0 * texture2D(uTex0, uv0).rgb * uGain0;
  if (w1 > 0.0) color += w1 * texture2D(uTex1, uv1).rgb * uGain1;
  return color / (w0 + w1);
}

void main() {
  vec2 pixel = vec2(gl_FragCoord.x, uOut.y - gl_FragCoord.y);
  vec3 direction = normalize(vec3((pixel - uVP) / uVF, 1.0)) * uVR;

  // 地板與四周牆面：視線離開場館盒子的位置
  float tBase = 1e9;
  for (int axis = 0; axis < 3; axis++) {
    float d = direction[axis];
    if (abs(d) > 1e-6) {
      float bound = d > 0.0 ? BOX_MAX[axis] : BOX_MIN[axis];
      float t = (bound - uVC[axis]) / d;
      if (t > 0.0) tBase = min(tBase, t);
    }
  }
  bool onNet = false;

  // 球網的網子那一段（z = 0 的直立面）
  if (abs(direction.z) > 1e-6) {
    float t = -uVC.z / direction.z;
    vec3 p = uVC + t * direction;
    if (t > 0.0 && t < tBase && abs(p.x) <= NET_HALF && p.y >= NET_TOP && p.y <= NET_BOTTOM) {
      tBase = t;
      onNet = true;
    }
  }

  vec3 basePoint = uVC + tBase * direction;
  vec3 color;
  if (onNet) {
    color = sampleBlend(basePoint, uNetCam < 0.5 ? 1.0 : 0.0, uNetCam < 0.5 ? 0.0 : 1.0, false);
  } else {
    // 接縫在球網：uSide0 那一側給第一台
    float w0 = smoothstep(-BLEND, BLEND, uSide0 * basePoint.z);
    color = sampleBlend(basePoint, w0, 1.0 - w0, true);
  }

  // 球員、球的直立面（面向虛擬相機）：最近的一塊，邊緣淡出，
  // 和後面的地板慢慢混過去，場線才不會在面的邊上斷掉
  float tBillboard = tBase;
  float billboardWeight = 0.0;
  vec3 billboardPoint = vec3(0.0);
  float billboardCamera = 0.0;
  for (int i = 0; i < ${MAX_BILLBOARDS}; i++) {
    vec4 a = uBBa[i];
    vec4 b = uBBb[i];
    if (b.z < 0.5) continue;
    vec3 center = vec3(a.x, FLOOR_Y, a.y);
    vec3 normal = normalize(vec3(uVC.x - center.x, 0.0, uVC.z - center.z));
    float denominator = dot(direction, normal);
    if (abs(denominator) < 1e-6) continue;
    float t = dot(center - uVC, normal) / denominator;
    if (t <= 0.0 || t >= tBillboard) continue;
    vec3 p = uVC + t * direction;
    vec3 tangent = vec3(-normal.z, 0.0, normal.x);
    float lateral = abs(dot(p - center, tangent));
    if (lateral > a.z || p.y < b.x || p.y > b.y) continue;
    // 左右、上緣都淡出；懸空的（球）下緣也淡出，站在地上的下緣就是地板
    float fade = min(0.25, 0.45 * a.z);
    float edge = 1.0 - smoothstep(0.55 * a.z, a.z, lateral);
    float topEdge = smoothstep(b.x, b.x + fade, p.y);
    float bottomEdge = b.w > 0.5 ? 1.0 - smoothstep(b.y - fade, b.y, p.y) : 1.0;
    tBillboard = t;
    billboardWeight = edge * topEdge * bottomEdge;
    billboardPoint = p;
    billboardCamera = a.w;
  }
  if (billboardWeight > 0.0) {
    vec3 billboardColor = sampleBlend(billboardPoint, billboardCamera < 0.5 ? 1.0 : 0.0, billboardCamera < 0.5 ? 0.0 : 1.0, false);
    color = mix(color, billboardColor, billboardWeight);
  }

  gl_FragColor = vec4(color, 1.0);
}
`


function cameraUniforms(params) {
  const { rotation: r, translation: t } = splitExtrinsic(params)
  const [fx, fy, cx, cy, k1 = 0, k2 = 0, p1 = 0, p2 = 0, k3 = 0] = params.intrinsic
  const useDistortion = params.useLensDistortion ?? true

  return {
    rotation: new THREE.Matrix3().set(...r),
    translation: new THREE.Vector3(...t),
    intrinsic: new THREE.Vector4(fx, fy, cx + (params.uOffset || 0), cy + (params.vOffset || 0)),
    distortionA: useDistortion ? new THREE.Vector4(k1, k2, p1, p2) : new THREE.Vector4(0, 0, 0, 0),
    distortionB: useDistortion ? k3 : 0,
    imageSize: new THREE.Vector2(params.imageWidth || 1920, params.imageHeight || 1200),
  }
}


// 不用 VideoTexture：它靠影片「顯示出新畫面」才更新，這裡的影片都藏起來，
// 停著時拖時間軸也不會觸發。改成影片時間變了就自己重傳
function createVideoTexture(video) {
  const texture = new THREE.Texture(video)
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = false
  // 原樣取像素值，輸出也不轉色彩空間
  texture.colorSpace = THREE.NoColorSpace
  return texture
}


/**
 * 跟著播放時鐘走的影片：播放 / 暫停 / 速度照 store，目前這格對應的影片
 * 時間和實際時間差太多就 seek
 */
function useFollowerVideo(videoRef, camera, source, getVideoTime) {
  const currentFrame = useAppStore(state => state.currentFrame)
  const playing = useAppStore(state => state.playing)
  const playbackRate = useAppStore(state => state.playbackRate)
  const fps = useAppStore(state => state.fps) || 50

  useEffect(() => {
    const video = videoRef.current
    if (!video || !source) return

    try {
      video.playbackRate = Number(playbackRate) || 1
    } catch {
      // 不支援的速度就照原速
    }

    if (playing) video.play()?.catch?.(() => {})
    else video.pause()
  }, [videoRef, source, playing, playbackRate])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !camera || !source) return

    const target = getVideoTime(currentFrame, fps, camera)
    const tolerance = playing ? FOLLOW_TOLERANCE_PLAYING : FOLLOW_TOLERANCE_PAUSED

    if (Number.isFinite(target) && Math.abs(video.currentTime - target) > tolerance) {
      try {
        video.currentTime = target
      } catch {
        // 還沒載入好，loadedmetadata 時再對齊
      }
    }
  }, [videoRef, camera, source, currentFrame, fps, playing, getVideoTime])
}


// 等某個事件，逾時回傳 false
function waitForEvent(target, eventName, timeoutMs) {
  return new Promise(resolve => {
    const timer = window.setTimeout(() => {
      target.removeEventListener(eventName, handle)
      resolve(false)
    }, timeoutMs)
    function handle() {
      window.clearTimeout(timer)
      resolve(true)
    }
    target.addEventListener(eventName, handle, { once: true })
  })
}


// 某一格的直立面（預設目前這格）：每位球員一塊、球一塊
function collectBillboards(cameras, frame = useAppStore.getState().currentFrame) {
  const state = useAppStore.getState()
  const billboards = []

  const replay = state.activeReplaySegmentId != null
    ? state.smplReplayBySegmentId?.get(state.activeReplaySegmentId)
    : null

  if (state.showSmplReplay !== false) {
    for (const player of replay?.players || []) {
      const pose = playerPoseAtFrame(player, frame)
      const trans = pose?.trans
      if (!Array.isArray(trans) || !trans.every(Number.isFinite)) continue

      // 跳起來時面跟著往上（骨盆約在離地 0.9 m）
      const top = Math.min(FLOOR_Y - PLAYER_HEIGHT, trans[1] - (PLAYER_HEIGHT - 0.9))
      billboards.push({
        x: trans[0],
        z: trans[2],
        halfWidth: PLAYER_HALF_WIDTH,
        top,
        bottom: FLOOR_Y,
        probe: [trans[0], trans[1], trans[2]],
      })
    }
  }

  const ball = state.trajByFrame?.get(frame)
  if (ball && [ball.x, ball.y, ball.z].every(Number.isFinite)) {
    billboards.push({
      x: ball.x,
      z: ball.z,
      halfWidth: BALL_HALF_WIDTH,
      top: ball.y - BALL_HALF_WIDTH,
      bottom: Math.min(FLOOR_Y, ball.y + BALL_HALF_WIDTH),
      floating: true,
      probe: [ball.x, ball.y, ball.z],
    })
  }

  return billboards
    .slice(0, MAX_BILLBOARDS)
    .map(item => ({ ...item, camera: pickBillboardCamera(item.probe, cameras) }))
    .filter(item => item.camera >= 0)
}


/**
 * views：兩台 [{ camera, source }]，第一台是播放時鐘（clockVideoRef 那支）。
 * getVideoTime(frame, fps, camera) 同 VideoPanel 的換算。
 */
export default function FullCourtStitchView({ views, clockVideoRef, getVideoTime, onClick }) {
  const containerRef = useRef(null)
  const canvasRef = useRef(null)
  const followerRef = useRef(null)
  const [error, setError] = useState('')

  const [clockView, followerView] = views

  // 背景板預先取樣要用最新的影片來源與時間換算
  const viewsRef = useRef(views)
  viewsRef.current = views
  const getVideoTimeRef = useRef(getVideoTime)
  getVideoTimeRef.current = getVideoTime

  useFollowerVideo(followerRef, followerView.camera, followerView.source, getVideoTime)

  useEffect(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    const paramsList = views.map(view => view.camera?.projection)

    if (!canvas || !container || !paramsList.every(params => params?.intrinsic && params?.extrinsic)) {
      return undefined
    }

    let renderer

    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false })
    } catch (reason) {
      setError(`無法建立 WebGL：${reason?.message || reason}`)
      return undefined
    }

    renderer.outputColorSpace = THREE.LinearSRGBColorSpace

    const cameras = paramsList.map(params => ({ params, side: cameraSide(params), uniforms: cameraUniforms(params) }))
    // 兩台負責同一側（相機擺法不是對稱的）時，第二台改負責另一側
    if (cameras[0].side === cameras[1].side) cameras[1].side = -cameras[0].side

    const billboardA = Array.from({ length: MAX_BILLBOARDS }, () => new THREE.Vector4())
    const billboardB = Array.from({ length: MAX_BILLBOARDS }, () => new THREE.Vector4())

    const uniforms = {
      uOut: { value: new THREE.Vector2(1, 1) },
      uVC: { value: new THREE.Vector3() },
      uVR: { value: new THREE.Matrix3() },
      uVF: { value: 1 },
      uVP: { value: new THREE.Vector2() },
      uSide0: { value: cameras[0].side },
      uNetCam: { value: 0 },
      uBBa: { value: billboardA },
      uBBb: { value: billboardB },
      uTex0: { value: null },
      uTex1: { value: null },
      uHas0: { value: 0 },
      uHas1: { value: 0 },
      uGain0: { value: new THREE.Vector3(1, 1, 1) },
      uGain1: { value: new THREE.Vector3(1, 1, 1) },
      uC0: { value: new THREE.Vector3(...cameraCenter(paramsList[0])) },
      uC1: { value: new THREE.Vector3(...cameraCenter(paramsList[1])) },
      uFloorColor: { value: new THREE.Vector3() },
      uHasFloorColor: { value: 0 },
      uBg0: { value: null },
      uBg1: { value: null },
      uHasBg0: { value: 0 },
      uHasBg1: { value: 0 },
      uBgTexel0: { value: new THREE.Vector2() },
      uBgTexel1: { value: new THREE.Vector2() },
    }

    cameras.forEach((camera, index) => {
      uniforms[`uR${index}`] = { value: camera.uniforms.rotation }
      uniforms[`uT${index}`] = { value: camera.uniforms.translation }
      uniforms[`uK${index}`] = { value: camera.uniforms.intrinsic }
      uniforms[`uDa${index}`] = { value: camera.uniforms.distortionA }
      uniforms[`uDb${index}`] = { value: camera.uniforms.distortionB }
      uniforms[`uImg${index}`] = { value: camera.uniforms.imageSize }
    })

    const material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    })
    const geometry = new THREE.PlaneGeometry(2, 2)
    const quad = new THREE.Mesh(geometry, material)
    quad.frustumCulled = false
    const scene = new THREE.Scene()
    scene.add(quad)
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)

    // 影片元素換了（換相機時 VideoPanel 會重建 <video>）就重建貼圖
    const textures = [null, null]
    const textureVideos = [null, null]
    const uploadedTimes = [null, null]
    const videoOf = index => (index === 0 ? clockVideoRef.current : followerRef.current)

    const syncTexture = index => {
      const video = videoOf(index)
      if (video !== textureVideos[index]) {
        textures[index]?.dispose()
        textures[index] = video ? createVideoTexture(video) : null
        textureVideos[index] = video
        uploadedTimes[index] = null
        uniforms[`uTex${index}`].value = textures[index]
      }
      const ready = Boolean(video && video.readyState >= 2 && !video.seeking && video.videoWidth > 0)
      if (ready && (video.width !== video.videoWidth || video.height !== video.videoHeight)) {
        // three 用 width / height 屬性當貼圖大小，<video> 沒設時是 0；
        // 顯示大小由 CSS 決定，設這兩個屬性不影響版面
        video.width = video.videoWidth
        video.height = video.videoHeight
        textures[index].dispose()
      }
      // 影片時間變了才重傳（停著時不重傳；播放中每次換格都會變）
      let uploaded = false
      if (ready && uploadedTimes[index] !== video.currentTime) {
        textures[index].needsUpdate = true
        uploadedTimes[index] = video.currentTime
        uploaded = true
      }
      // 至少傳過一次才拿來取樣（還沒傳的貼圖是黑的）
      uniforms[`uHas${index}`].value = uploadedTimes[index] != null ? 1 : 0
      return uploaded
    }

    // 背景板：每台兩張輪流讀寫
    const backgrounds = cameras.map((item, index) => {
      const { width, height } = item.uniforms.imageSize
      const targetHeight = Math.round(BACKGROUND_WIDTH * height / width)
      const targets = [0, 1].map(() => new THREE.WebGLRenderTarget(BACKGROUND_WIDTH, targetHeight, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
      }))
      const backgroundMaterial = new THREE.ShaderMaterial({
        uniforms: {
          uLive: { value: null },
          uPrevious: { value: null },
          uR: { value: item.uniforms.rotation },
          uK: { value: item.uniforms.intrinsic },
          uImg: { value: item.uniforms.imageSize },
          uC: { value: new THREE.Vector3(...cameraCenter(item.params)) },
          uAlpha: { value: BACKGROUND_ALPHA },
          uInit: { value: 1 },
          uBBa: { value: billboardA },
          uBBb: { value: billboardB },
        },
        vertexShader: VERTEX_SHADER,
        fragmentShader: BACKGROUND_FRAGMENT_SHADER,
        depthTest: false,
        depthWrite: false,
      })
      const backgroundScene = new THREE.Scene()
      const backgroundQuad = new THREE.Mesh(geometry, backgroundMaterial)
      backgroundQuad.frustumCulled = false
      backgroundScene.add(backgroundQuad)
      uniforms[`uBgTexel${index}`].value.set(1 / BACKGROUND_WIDTH, 1 / targetHeight)
      return { index, targets, material: backgroundMaterial, scene: backgroundScene, current: 0, initialized: false, primeCount: 0 }
    })

    // live：拿來更新的畫面（預設這台的即時影片）；alpha：往它靠多少
    const updateBackground = (background, live = textures[background.index], alpha = BACKGROUND_ALPHA) => {
      const { index, targets, material: backgroundMaterial } = background
      const next = 1 - background.current
      backgroundMaterial.uniforms.uLive.value = live
      backgroundMaterial.uniforms.uAlpha.value = alpha
      backgroundMaterial.uniforms.uPrevious.value = targets[background.current].texture
      backgroundMaterial.uniforms.uInit.value = background.initialized ? 0 : 1
      renderer.setRenderTarget(targets[next])
      renderer.render(background.scene, camera)
      renderer.setRenderTarget(null)
      background.current = next
      background.initialized = true
      uniforms[`uBg${index}`].value = targets[next].texture
      uniforms[`uHasBg${index}`].value = 1
    }

    // 亮度對齊：兩台在接縫附近同一批地板點的顏色
    const sampleCanvases = [0, 1].map(() => document.createElement('canvas'))
    const sampleContexts = sampleCanvases.map(item => item.getContext('2d', { willReadFrequently: true }))
    let gains = [[1, 1, 1], [1, 1, 1]]
    let lastGainTime = 0

    const updateGains = now => {
      if (now - lastGainTime < GAIN_INTERVAL_MS) return
      lastGainTime = now

      const pixels = []
      for (let index = 0; index < 2; index += 1) {
        const video = videoOf(index)
        const context = sampleContexts[index]
        if (!video || video.readyState < 2 || !context) return
        const { width, height } = cameras[index].uniforms.imageSize
        const sampleHeight = Math.round(GAIN_SAMPLE_WIDTH * height / width)
        sampleCanvases[index].width = GAIN_SAMPLE_WIDTH
        sampleCanvases[index].height = sampleHeight
        try {
          context.drawImage(video, 0, 0, GAIN_SAMPLE_WIDTH, sampleHeight)
          pixels.push({ data: context.getImageData(0, 0, GAIN_SAMPLE_WIDTH, sampleHeight).data, scale: GAIN_SAMPLE_WIDTH / width, sampleHeight })
        } catch {
          // 跨網域影片讀不到像素就不調亮度
          return
        }
      }

      const samples = []
      for (const point of GAIN_SAMPLE_POINTS) {
        const colors = cameras.map((item, index) => {
          const projection = project3DToImage(point, item.params)
          if (!projection?.insideImage) return null
          const { data, scale, sampleHeight } = pixels[index]
          const x = Math.min(GAIN_SAMPLE_WIDTH - 1, Math.max(0, Math.round(projection.u * scale)))
          const y = Math.min(sampleHeight - 1, Math.max(0, Math.round(projection.v * scale)))
          const offset = (y * GAIN_SAMPLE_WIDTH + x) * 4
          return [data[offset], data[offset + 1], data[offset + 2]]
        })
        if (colors[0] && colors[1]) samples.push(colors)
      }

      const next = computeGains(samples)
      if (!next) return
      gains = gains.map((gain, index) => gain.map((value, channel) => (
        value + (next[index][channel] - value) * GAIN_SMOOTHING
      )))
      uniforms.uGain0.value.set(...gains[0])
      uniforms.uGain1.value.set(...gains[1])

      // 兩台都被球員擋住的地板填這個顏色（看起來像影子）
      const fill = floorColor(samples, gains)
      if (fill) {
        uniforms.uFloorColor.value.set(...fill)
        uniforms.uHasFloorColor.value = 1
      }
    }

    const writeBillboards = billboards => {
      for (let index = 0; index < MAX_BILLBOARDS; index += 1) {
        const item = billboards[index]
        if (item) {
          billboardA[index].set(item.x, item.z, item.halfWidth, item.camera)
          billboardB[index].set(item.top, item.bottom, 1, item.floating ? 1 : 0)
        } else {
          billboardB[index].set(0, 0, 0, 0)
        }
      }
    }

    // 背景板預先取樣：另開兩支隱藏影片，跳到這個 rally 裡前後幾秒，每個時間點
    // 用那一格的球員位置當遮罩疊進背景板（平均）。球員在不同時間站在不同地方，
    // 一進入就有乾淨的地板，不必等播放；換 rally 時再做一次。
    // 只在有 SMPL 球員位置的 rally 範圍內取樣，否則遮不到球員反而弄髒背景板
    const primeQueue = []
    const primerVideos = []
    const primerTextures = new Map()
    let primeRun = 0
    let primedSegment

    const primeBackgrounds = async segmentId => {
      const run = ++primeRun
      const state = useAppStore.getState()
      const replay = state.smplReplayBySegmentId?.get(segmentId)
      const fps = state.fps || 50
      const center = state.currentFrame
      if (!replay) return

      const frames = PRIME_OFFSETS_SEC
        .map(seconds => center + Math.round(seconds * fps))
        .filter(frame => frame >= replay.start_frame && frame <= replay.end_frame)

      await Promise.all(viewsRef.current.map(async (view, index) => {
        if (!view.source || !view.camera) return
        const video = document.createElement('video')
        primerVideos.push(video)
        video.muted = true
        video.crossOrigin = 'anonymous'
        video.preload = 'auto'
        video.src = view.source
        if (!await waitForEvent(video, 'loadedmetadata', PRIME_SEEK_TIMEOUT_MS)) return

        for (const frame of frames) {
          if (run !== primeRun) return
          video.currentTime = getVideoTimeRef.current(frame, fps, view.camera)
          if (!await waitForEvent(video, 'seeked', PRIME_SEEK_TIMEOUT_MS)) continue
          if (run !== primeRun || video.readyState < 2) return
          video.width = video.videoWidth
          video.height = video.videoHeight
          // 交給畫面迴圈疊進背景板，疊完才跳下一個時間點
          await new Promise(done => primeQueue.push({ index, frame, video, done }))
        }

        primerTextures.get(video)?.dispose()
        primerTextures.delete(video)
        video.removeAttribute('src')
        video.load()
      }))
    }

    const processPrimeQueue = () => {
      const item = primeQueue.shift()
      if (!item) return
      let texture = primerTextures.get(item.video)
      if (!texture) {
        texture = createVideoTexture(item.video)
        primerTextures.set(item.video, texture)
      }
      texture.needsUpdate = true
      const background = backgrounds[item.index]
      writeBillboards(collectBillboards(cameras, item.frame))
      // 幾個時間點平均（第 k 張佔 1 / (k + 1)）
      background.primeCount += 1
      updateBackground(background, texture, 1 / (background.primeCount + 1))
      item.done()
    }

    let size = [0, 0]
    let frameId = 0

    const render = now => {
      frameId = window.requestAnimationFrame(render)

      const pixelRatio = window.devicePixelRatio || 1
      const width = Math.max(1, Math.round(container.clientWidth * pixelRatio))
      const height = Math.max(1, Math.round(container.clientHeight * pixelRatio))

      if (width !== size[0] || height !== size[1]) {
        size = [width, height]
        renderer.setSize(width, height, false)
        const virtual = buildVirtualCamera(paramsList[0], paramsList[1], width, height)
        uniforms.uOut.value.set(width, height)
        uniforms.uVC.value.set(...virtual.center)
        uniforms.uVR.value.set(...virtual.rotation)
        uniforms.uVF.value = virtual.focal
        uniforms.uVP.value.set(...virtual.principal)
      }

      const uploaded = [syncTexture(0), syncTexture(1)]
      updateGains(now)

      const state = useAppStore.getState()
      const segmentId = state.activeReplaySegmentId
      if (segmentId != null && segmentId !== primedSegment && state.smplReplayBySegmentId?.has(segmentId)) {
        primedSegment = segmentId
        primeBackgrounds(segmentId)
      }
      processPrimeQueue()

      writeBillboards(collectBillboards(cameras))

      // 新的一格才更新背景板（要在 billboard 更新之後，遮罩才是這一格的球員）
      backgrounds.forEach(background => {
        if (uploaded[background.index]) updateBackground(background)
      })

      renderer.render(scene, camera)
    }

    frameId = window.requestAnimationFrame(render)

    return () => {
      window.cancelAnimationFrame(frameId)
      primeRun += 1
      primeQueue.splice(0).forEach(item => item.done())
      primerVideos.forEach(video => {
        video.removeAttribute('src')
        video.load()
      })
      primerTextures.forEach(texture => texture.dispose())
      textures.forEach(texture => texture?.dispose())
      backgrounds.forEach(background => {
        background.targets.forEach(target => target.dispose())
        background.material.dispose()
      })
      geometry.dispose()
      material.dispose()
      renderer.dispose()
    }
    // views 的相機參數變了才重建；影片來源換了由 syncTexture 處理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [views[0].camera, views[1].camera, clockVideoRef])

  // 第二台載入好時對齊到目前這格；播放中就接著播
  const alignFollower = () => {
    const video = followerRef.current
    const { camera } = followerView
    if (!video || !camera) return
    const state = useAppStore.getState()
    try {
      video.playbackRate = Number(state.playbackRate) || 1
      video.currentTime = getVideoTime(state.currentFrame, state.fps || 50, camera)
    } catch {
      // 對不齊就等下一次 seek
    }
    if (state.playing) video.play()?.catch?.(() => {})
  }

  const missing = views.filter(view => !view.source).map(view => `cam ${view.camera?.index ?? '?'}`)
  const noParams = views.filter(view => !(view.camera?.projection?.intrinsic && view.camera?.projection?.extrinsic))

  return (
    <div ref={containerRef} className="absolute inset-0 z-10 bg-black" onClick={onClick}>
      <canvas ref={canvasRef} className="block w-full h-full" />

      {followerView.source && (
        <video
          ref={followerRef}
          key={`${followerView.camera?.id}|${followerView.source}`}
          src={followerView.source}
          crossOrigin="anonymous"
          onLoadedMetadata={alignFollower}
          preload="auto"
          playsInline
          muted
          className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
        />
      )}

      <span className="pointer-events-none absolute top-2 left-2 rounded bg-zinc-950/70 px-1.5 py-0.5 text-[11px] text-zinc-300">
        合成：cam {clockView.camera?.index} + cam {followerView.camera?.index}
      </span>

      {(missing.length > 0 || noParams.length > 0 || error) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 mx-auto w-fit rounded bg-black/70 px-3 py-1.5 text-xs text-zinc-300">
          {error
            || (noParams.length
              ? `cam ${noParams.map(view => view.camera?.index).join('、')} 沒有相機參數，無法合成`
              : `請先載入 ${missing.join('、')} 的影片；沒載入的那半場會是黑的`)}
        </div>
      )}
    </div>
  )
}
