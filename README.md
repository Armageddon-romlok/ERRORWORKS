<div align="center">

# ERRORWORKS

**Real-time Dithering, Halftone & Color Quantization Studio for Images & Video**  
Berjalan 100% di browser menggunakan WebGL2 & HTML5 Canvas — tanpa backend, tanpa instalasi.

[![Live Demo](https://img.shields.io/badge/LIVE_DEMO-OPEN_APP-D95D39?style=for-the-badge)](https://armageddon-romlok.github.io/ERRORWORKS/)
[![License](https://img.shields.io/badge/LICENSE-MIT-141414?style=for-the-badge)](#license)
[![Zero Build](https://img.shields.io/badge/SINGLE_FILE-HTML5-6E6E6A?style=for-the-badge)](#menjalankan-secara-lokal)

<br />

![ERRORWORKS Main Interface](tests/screenshots/default-1440x900.png)

</div>

---

## ✨ Fitur Utama

- **Multiple Dithering & Halftone Algorithms**  
  Pilih berbagai algoritma real-time dari drawer kiri (`algorithms ›`):
  - *Stochastic*: Random Threshold, Blue Noise, White Noise, Interleaved Gradient Noise
  - *Ordered Matrix*: Bayer 2×2, 4×4, 8×8, 16×16, Clustered Dot
  - *Error Diffusion*: Floyd-Steinberg, Atkinson, Stucki, Jarvis-Judice-Ninke, Burkes, Sierra Lite
  - *Halftone & Pattern*: Dot Grid, Line Screen, Crosshatch, Pixel Glyph
- **Dot Grid & Palette Control**  
  Atur ukuran titik (`px` / `%` / `across` / `dpi`), bentuk dot, *stretch dot*, mode warna (`tone` / `true` / `colour`), kedalaman warna, serta palet kurasi siap pakai.
- **Layer & Protect Zone**  
  Pisahkan area subjek dan background menggunakan masking interaktif (*protect zone*) serta perbandingan **Before / After** dan **Loupe**.
- **Video Timeline & Audio-Reactive Motion**  
  Dukungan upload gambar (PNG/JPG/WebP/GIF) dan video (MP4/WebM) dengan kontrol playback, scrubber frame, serta animasi efek yang dapat disinkronkan.
- **Export Instan**  
  Simpan hasil langsung dari browser ke format **PNG**, **JPG**, **SVG**, atau rekaman **Video (WebM/MP4)**.
- **Single-File & Privasi Aman**  
  Seluruh pemrosesan dilakukan di GPU/browser perangkatmu sendiri—file media tidak pernah di-upload ke server mana pun.

---

## 📸 Preview

| Algorithms Drawer | Protect Zone & Before/After |
| :---: | :---: |
| ![Drawer Open](tests/screenshots/drawer-open-1440x900.png) | ![Protect Zone](tests/screenshots/protect-beforeafter-1440x900.png) |

---

## 🚀 Cara Menggunakan

### Online (Paling Cepat)
Langsung buka link demo: **[armageddon-romlok.github.io/ERRORWORKS](https://armageddon-romlok.github.io/ERRORWORKS/)**

### Menjalankan Secara Lokal
1. Clone repository ini:
   ```bash
   git clone [https://github.com/Armageddon-romlok/ERRORWORKS.git](https://github.com/Armageddon-romlok/ERRORWORKS.git)
