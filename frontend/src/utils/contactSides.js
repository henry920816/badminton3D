/*
 * 擊球偵測用了只有 2 台相機的點之後，多抓到的擊球要過檢查才採用。
 *
 * 2 台的點補上了 2 組以上的點中斷的地方，原本漏抓的回擊因此抓得到
 * （match 69 第 1 個 rally 的 434）；但 2 台的點雜訊大，也會多出假擊球。
 * 原本（只用 2 組以上的點）就抓得到的擊球不檢查。
 *
 * 只靠 2 台的點才抓到的擊球，下面兩項任一項成立就採用：
 *
 *   換邊：和前一拍在球網不同側。羽球每一拍一定在球網兩側輪流。
 *         但前一拍和這一拍之間若有一大段沒拍到，中間那一拍根本抓不到，
 *         就會看起來同側（434 和前一拍 298 就是這樣），所以只靠換邊會
 *         把真的回擊丟掉。
 *   方向：擊球前球往擊球員那半場飛（遠離球網），擊球後往球網飛。
 *         只看這次擊球前後的點，不需要知道前一拍。
 *
 * match 69 整場（66 個 rally，用相鄰兩拍換邊的比例當準確度）：
 *   只用 2 組以上的點      610 拍  80.5%（漏抓 434）
 *   加 2 台的點、不檢查    701 拍  76.6%
 *   只檢查換邊             666 拍  81.0%（434 被丟掉）
 *   只檢查方向             637 拍  79.3%
 *   任一項成立（現在的）   679 拍  79.3%
 *
 * 座標同 ball_traj 的 raw：z 是球場長邊，球網在 z = 0。擊球在哪一側用
 * 擊球前最後一個點判斷（擊球物件的 position 是另一套座標，z 正負相反，
 * 不拿來和點比）。
 */

import { MAX_FRAME_GAP } from './ballPath.js'

// 只用 2 組以上的點抓到的擊球在這麼多格以內，就算同一次擊球（加了 2 台
// 的點之後，同一次擊球的位置會差幾格）
const SUPPORT_FRAMES = MAX_FRAME_GAP

// 離球網不到這麼遠（公尺）就分不出在哪一側
const NET_MARGIN = 0.3

// 方向檢查看擊球前後各這麼多格內的點
const MOTION_WINDOW = 8


function pointsAround(points, contact) {
  const near = points.filter(point => Math.abs(point.frame - contact.frame) <= MOTION_WINDOW)

  return {
    before: near.filter(point => point.frame < contact.frame),
    after: near.filter(point => point.frame > contact.frame),
  }
}


// 擊球在球網哪一側：擊球前最後一個點的 z 正負，分不出來是 0
function sideOf(points, contact) {
  const { before } = pointsAround(points, contact)
  const z = before[before.length - 1]?.z

  if (!Number.isFinite(z) || Math.abs(z) < NET_MARGIN) return 0

  return Math.sign(z)
}


// 擊球前往擊球員那半場飛、擊球後往球網飛
function movesLikeHit(points, contact) {
  const { before, after } = pointsAround(points, contact)
  if (before.length < 2 || after.length < 2) return false

  const side = sideOf(points, contact)
  if (!side) return false

  const incoming = before[before.length - 1].z - before[0].z
  const outgoing = after[after.length - 1].z - after[0].z

  return Math.sign(incoming) === side && Math.sign(outgoing) === -side
}


/**
 * combined：用 2 組以上的點加上 2 台的點偵測到的擊球（依 frame 排序）。
 * strict：只用 2 組以上的點偵測到的擊球。
 * points：偵測用的點（raw 座標，依 frame 排序），判斷側與方向用。
 * 回傳 combined 裡要採用的擊球，順序不變。
 */
export function acceptTwoCameraContacts(combined, strict, points) {
  const supported = combined.map(contact => (
    (strict || []).some(item => Math.abs(item.frame - contact.frame) <= SUPPORT_FRAMES)
  ))

  const accepted = []

  combined.forEach((contact, index) => {
    if (supported[index]) {
      accepted.push(contact)
      return
    }

    // 換邊：和前一個採用的擊球比；這是第一個的話，和後面第一個有支持的擊球比
    const side = sideOf(points, contact)
    const previous = accepted[accepted.length - 1]
    const next = combined.find((item, k) => k > index && supported[k])
    const reference = previous || next
    const referenceSide = reference ? sideOf(points, reference) : 0
    const alternates = Boolean(side && referenceSide && referenceSide !== side)

    if (alternates || movesLikeHit(points, contact)) accepted.push(contact)
  })

  return accepted
}
