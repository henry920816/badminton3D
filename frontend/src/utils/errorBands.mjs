export const bands = [
  {min: 100, label: '100–<200', color: '#facc15'},
  {min: 200, label: '200–<300', color: '#f97316'},
  {min: 300, label: '≥300', color: '#ef4444'}
]

export function bandIndex(px) {
  if (!Number.isFinite(px) || px < 0) return -2
  for (let i = bands.length - 1; i >= 0; i--) {
    if (px >= bands[i].min) return i
  }
  return -1
}

export function bandColor(px) {
  const i = bandIndex(px)
  return i === -2 ? '#27272a' : i === -1 ? '#111113' : bands[i].color
}
