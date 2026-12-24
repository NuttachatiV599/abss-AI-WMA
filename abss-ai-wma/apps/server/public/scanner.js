// Reads a barcode or QR with the phone's camera. The decoder (zxing-cpp, compiled to WebAssembly) is served from our own
// site and is the same on every phone: iPhone browsers have no barcode reader of their own.

import { esc } from './common.js';

const VENDOR = '/vendor/zxing';
// What is printed on goods, cartons and location labels.
const FORMATS = ['EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code128', 'Code39', 'ITF', 'QRCode', 'DataMatrix'];
const OPTIONS = { formats: FORMATS, tryHarder: true, tryInvert: false, maxNumberOfSymbols: 8 };
const MAX_SIDE = 1280;       // pixels given to the decoder; more is slower, not better
const MAX_PHOTO_SIDE = 2400;
const PAUSE_MS = 60;

let decoder = null;
function loadDecoder() {
  decoder ??= import(`${VENDOR}/es/reader/index.js`).then(async (zxing) => {
    await zxing.prepareZXingModule({ overrides: { locateFile: () => `${VENDOR}/reader/zxing_reader.wasm` }, fireImmediately: true });
    return zxing;
  }).catch((e) => { decoder = null; throw e; }); // asked again at the next scan
  return decoder;
}

/** The code nearest the middle of the picture, or null: a shelf often shows several at once. */
export function nearestMiddle(results, width, height) {
  const off = ({ position: p }) => Math.hypot((p.topLeft.x + p.bottomRight.x - width) / 2, (p.topLeft.y + p.bottomRight.y - height) / 2);
  return results.filter((r) => r.isValid && r.text.trim()).sort((a, b) => off(a) - off(b))[0]?.text.trim() ?? null;
}

/** The part of the video's own pixels that lies under `frame`; the video fills its box (object-fit: cover). */
export function pixelsUnder(video, box, frame) {
  const scale = Math.max(box.width / video.videoWidth, box.height / video.videoHeight);
  return {
    x: (video.videoWidth - box.width / scale) / 2 + (frame.left - box.left) / scale,
    y: (video.videoHeight - box.height / scale) / 2 + (frame.top - box.top) / scale,
    width: frame.width / scale, height: frame.height / scale,
  };
}

const canvas = () => canvas.el ??= document.createElement('canvas');
async function read(zxing, source, area, maxSide) {
  const shrink = Math.min(1, maxSide / Math.max(area.width, area.height));
  const [w, h] = [Math.round(area.width * shrink), Math.round(area.height * shrink)];
  Object.assign(canvas(), { width: w, height: h });
  const g = canvas().getContext('2d', { willReadFrequently: true });
  g.drawImage(source, area.x, area.y, area.width, area.height, 0, 0, w, h);
  return nearestMiddle(await zxing.readBarcodes(g.getImageData(0, 0, w, h), OPTIONS), w, h);
}

function whyNoCamera(e) {
  if (!navigator.mediaDevices?.getUserMedia) return 'เบราว์เซอร์นี้เปิดกล้องไม่ได้ เปิดหน้านี้ใน Safari หรือ Chrome ผ่าน https';
  if (e.name === 'NotAllowedError') return 'ยังไม่ได้อนุญาตให้ใช้กล้อง เปิดสิทธิ์กล้องของเว็บนี้ในการตั้งค่าเบราว์เซอร์ แล้วกดสแกนอีกครั้ง';
  if (e.name === 'NotFoundError') return 'ไม่พบกล้องในเครื่องนี้';
  if (e.name === 'NotReadableError') return 'แอปอื่นกำลังใช้กล้องอยู่ ปิดแอปนั้นแล้วลองใหม่';
  return `เปิดกล้องไม่ได้ (${e.message})`;
}

// Sound may only start from a tap, so it is prepared when the scanner opens.
let audio = null;
function beep() {
  navigator.vibrate?.(60);
  if (audio?.state !== 'running') return;
  const tone = audio.createOscillator(), volume = audio.createGain();
  tone.frequency.value = 1320;
  volume.gain.value = 0.15;
  tone.connect(volume).connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime + 0.09);
}

/** Opens the camera over the page. Resolves with the code, or null when the person closes it. Call it from a tap. */
export function scanCode(title) {
  try { audio ??= new AudioContext(); audio.resume().catch(() => {}); } catch { /* no sound on this device */ }
  const dialog = document.createElement('dialog');
  dialog.className = 'scanner';
  dialog.innerHTML = `
    <video playsinline muted autoplay></video>
    <div class="scan-frame" aria-hidden="true"></div>
    <p class="scan-title">${esc(title)}</p>
    <div class="scan-foot"><p role="status">กำลังเปิดกล้อง…</p>
      <label class="button" hidden>ถ่ายรูปบาร์โค้ดแทน<input type="file" accept="image/*" capture="environment" hidden></label>
      <div><button type="button" class="ghost" data-torch hidden aria-pressed="false">ไฟฉาย</button><button type="button" class="ghost" data-close>ปิด</button></div></div>`;
  const video = dialog.querySelector('video');
  const photo = dialog.querySelector('input');
  const torch = dialog.querySelector('[data-torch]');
  const say = (text) => { dialog.querySelector('[role="status"]').textContent = text; };
  document.body.append(dialog);
  dialog.showModal();

  return new Promise((resolve) => {
    let stream = null, closed = false;
    const finish = (code = null) => {
      if (closed) return;
      closed = true;
      stream?.getTracks().forEach((t) => t.stop());
      document.removeEventListener('visibilitychange', onHide);
      if (code) beep();
      dialog.remove();
      resolve(code);
    };
    const onHide = () => { if (document.hidden && stream) finish(); }; // the camera does not stay on in a pocket
    document.addEventListener('visibilitychange', onHide);
    dialog.addEventListener('close', () => finish());
    dialog.querySelector('[data-close]').addEventListener('click', () => finish());

    photo.addEventListener('change', async () => {
      const [file] = photo.files;
      photo.value = '';
      if (!file) return;
      say('กำลังอ่านรูป…');
      try {
        const picture = await createImageBitmap(file);
        const code = await read(await loadDecoder(), picture, { x: 0, y: 0, width: picture.width, height: picture.height }, MAX_PHOTO_SIDE);
        if (code) finish(code); else say('อ่านบาร์โค้ดในรูปไม่ได้ ถ่ายใหม่ให้ใกล้และชัดขึ้น');
      } catch { say('อ่านรูปนี้ไม่ได้ ลองถ่ายใหม่'); }
    });

    async function openCamera() {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      if (closed) return stream.getTracks().forEach((t) => t.stop()); // closed while the phone was asking
      const [track] = stream.getVideoTracks();
      track.addEventListener('ended', () => finish());
      const can = track.getCapabilities?.() ?? {};
      if (can.focusMode?.includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      torch.hidden = !can.torch;
      torch.addEventListener('click', async () => {
        const on = torch.getAttribute('aria-pressed') !== 'true';
        try { await track.applyConstraints({ advanced: [{ torch: on }] }); torch.setAttribute('aria-pressed', String(on)); } catch { torch.hidden = true; }
      });
      video.srcObject = stream;
      await video.play();
    }

    async function watch(zxing) {
      say('วางบาร์โค้ดหรือ QR ให้อยู่ในกรอบ');
      let last = null;
      while (!closed) {
        if (video.videoWidth) {
          // as high as the frame but the whole width: a long barcode that sticks out of the frame still reads
          const box = video.getBoundingClientRect(), frame = dialog.querySelector('.scan-frame').getBoundingClientRect();
          const area = pixelsUnder(video, box, { left: box.left, top: frame.top, width: box.width, height: frame.height });
          const code = await read(zxing, video, area, MAX_SIDE);
          if (code && code === last) return finish(code); // the same twice: a blurred frame can be misread
          last = code;
        }
        await new Promise((next) => setTimeout(next, PAUSE_MS));
      }
    }

    (async () => {
      const loading = loadDecoder();
      loading.catch(() => {}); // answered below
      try { await openCamera(); } catch (e) {
        say(whyNoCamera(e));
        dialog.querySelector('label').hidden = false;
        return;
      }
      try { await watch(await loading); } catch { say('โหลดตัวอ่านบาร์โค้ดไม่ได้ ตรวจสัญญาณ แล้วปิดและสแกนใหม่'); }
    })();
  });
}
