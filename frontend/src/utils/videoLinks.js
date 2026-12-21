export function detectCameraIdFromFileName(fileName) {
  const name = String(fileName || '').toLowerCase();
  const simpleMatch = name.match(/^([0-9])\.mp4$/);
  if (simpleMatch) {
    return `cam${simpleMatch[1]}`;
  }
  const cameraMatch = name.match(/(?:cam|camera)[_-]?([0-9])\.mp4$/);
  if (cameraMatch) {
    return `cam${cameraMatch[1]}`;
  }
  return null;
}

export function scopeFor(api, id) {
  return 'badminton.videos.' + JSON.stringify([api, String(id)]);
}

export function remember(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

export function recalled(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export async function videoLinks(scope, handles) {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('badminton-video-links', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('links');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = database.transaction('links', handles === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('links');
      const request = handles === undefined ? store.get(scope) :
        handles === null ? store.delete(scope) : store.put(handles, scope);
      tx.oncomplete = () => resolve(request.result || {});
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    database.close();
  }
}

export async function openVideos(handles, ask = false) {
  const files = {};
  const pending = {};
  const missing = [];
  await Promise.all(Object.entries(handles).map(async ([id, handle]) => {
    try {
      const access = ask ? await handle.requestPermission({mode:'read'}) : await handle.queryPermission({mode:'read'});
      if (access !== 'granted') {
        pending[id] = handle;
        return;
      }
      files[id] = await handle.getFile();
    } catch (error) {
      if (error.name === 'NotAllowedError' || error.name === 'SecurityError') pending[id] = handle;
      else missing.push(id);
    }
  }));
  return {files, pending, missing};
}

export function cameraFiles(files, cameras) {
  const mapped = {};
  for (const file of files) {
    const id = detectCameraIdFromFileName(file.name);
    if (id && cameras.some(camera => camera.id === id)) mapped[id] = file;
  }
  return mapped;
}
