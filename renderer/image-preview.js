'use strict';

const image = document.querySelector('#image');
const level = document.querySelector('#level');
const title = document.querySelector('#title');
let zoom = 1;

function updateZoom() {
  image.style.transform = `scale(${zoom})`;
  level.textContent = `${Math.round(zoom * 100)}%`;
}

function setImage(payload) {
  if (!payload || typeof payload.src !== 'string' || !payload.src.startsWith('data:image/')) return;
  image.src = payload.src;
  image.alt = String(payload.alt || 'Screenshot');
  title.textContent = image.alt;
  zoom = 1;
  updateZoom();
}

document.querySelector('#zoomOut').addEventListener('click', () => { zoom = Math.max(.25, Math.round((zoom - .1) * 10) / 10); updateZoom(); });
document.querySelector('#zoomReset').addEventListener('click', () => { zoom = 1; updateZoom(); });
document.querySelector('#zoomIn').addEventListener('click', () => { zoom = Math.min(4, Math.round((zoom + .1) * 10) / 10); updateZoom(); });
document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  if (event.key === '+' || event.key === '=') zoom = Math.min(4, Math.round((zoom + .1) * 10) / 10);
  else if (event.key === '-' || event.key === '_') zoom = Math.max(.25, Math.round((zoom - .1) * 10) / 10);
  else if (event.key === '0') zoom = 1;
  else return;
  event.preventDefault();
  updateZoom();
});

window.imagePreview.onImage(setImage);
