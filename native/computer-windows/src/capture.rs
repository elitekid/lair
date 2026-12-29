use crate::desktop::*;
use std::{
    ptr::null_mut,
    time::{Duration, Instant},
};
use windows::{
    core::{factory, Interface, Result as WinResult},
    Graphics::{
        Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem},
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::{HMODULE, HWND},
        Graphics::{Direct3D::*, Direct3D11::*, Dxgi::IDXGIDevice},
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
    },
};

pub struct Picture {
    pub rect: Rect,
    pub at: f64,
    pub pixels: Vec<u8>, // premultiplied BGRA, top down
}
fn valid(r: Rect) -> bool {
    r.width() > 0 && r.height() > 0 && r.width() as i64 * r.height() as i64 <= 40_000_000
}

struct Device {
    device: ID3D11Device,
    ctx: ID3D11DeviceContext,
    rt: IDirect3DDevice,
}
impl Device {
    unsafe fn new(driver: D3D_DRIVER_TYPE) -> WinResult<Self> {
        let (mut device, mut ctx) = (None, None);
        D3D11CreateDevice(
            None,
            driver,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut ctx),
        )?;
        let device = device.unwrap();
        let dxgi: IDXGIDevice = device.cast()?;
        let rt = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)?.cast()?;
        Ok(Self { device, ctx: ctx.unwrap(), rt })
    }

    unsafe fn read(&self, src: &ID3D11Texture2D, r: Rect) -> WinResult<Picture> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        src.GetDesc(&mut desc);
        if !valid(r) || desc.Width < r.width() as u32 || desc.Height < r.height() as u32 {
            return Err(windows::core::Error::from(windows::Win32::Foundation::E_INVALIDARG));
        }
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        let mut staging = None;
        self.device.CreateTexture2D(&desc, None, Some(&mut staging))?;
        let staging = staging.unwrap();
        self.ctx.CopyResource(&staging, src);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        self.ctx.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        let stride = r.width() as usize * 4;
        let mut pixels = vec![0; stride * r.height() as usize];
        for (y, row) in pixels.chunks_exact_mut(stride).enumerate() {
            let ptr = mapped.pData.cast::<u8>().add(y * mapped.RowPitch as usize);
            row.copy_from_slice(std::slice::from_raw_parts(ptr, stride));
        }
        self.ctx.Unmap(&staging, 0);
        Ok(Picture { rect: r, at: 0.0, pixels })
    }

    unsafe fn wgc(&self, w: Win, r: Rect, after: f64, until: Instant) -> Option<Picture> {
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().ok()?;
        let item: GraphicsCaptureItem = interop.CreateForWindow(HWND(w as _)).ok()?;
        let size = item.Size().ok()?;
        if size.Width <= 0 || size.Height <= 0 || size.Width as i64 * size.Height as i64 > 40_000_000 {
            return None;
        }
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &self.rt,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            size,
        )
        .ok()?;
        let session = pool.CreateCaptureSession(&item).ok()?;
        let _ = session.SetIsCursorCaptureEnabled(false);
        let result = (|| {
            session.StartCapture().ok()?;
            while Instant::now() < until {
                if let Ok(f) = pool.TryGetNextFrame() {
                    let stamp = f.SystemRelativeTime().ok()?.Duration;
                    let at = stamp as f64 / 10_000.0;
                    if at <= after {
                        let _ = f.Close();
                        std::thread::sleep(Duration::from_millis(4));
                        continue;
                    }
                    let area = f.ContentSize().ok()?;
                    if area.Width != size.Width || area.Height != size.Height {
                        return None;
                    }
                    let access: IDirect3DDxgiInterfaceAccess = f.Surface().ok()?.cast().ok()?;
                    let src: ID3D11Texture2D = access.GetInterface().ok()?;
                    let mut actual = r;
                    actual.right = r.left.checked_add(area.Width)?;
                    actual.bottom = r.top.checked_add(area.Height)?;
                    let mut pic = self.read(&src, actual).ok()?;
                    let _ = f.Close();
                    pic.at = at;
                    return Some(pic);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            None
        })();
        let _ = session.Close();
        let _ = pool.Close();
        result
    }
}
#[link(name = "kernel32")]
extern "system" {
    fn QueryPerformanceCounter(value: *mut i64) -> i32;
    fn QueryPerformanceFrequency(value: *mut i64) -> i32;
}

// WGC SystemRelativeTime is QPC expressed in 100 ns units.
pub fn clock() -> f64 {
    let (mut value, mut freq) = (0, 0);
    unsafe {
        QueryPerformanceCounter(&mut value);
        QueryPerformanceFrequency(&mut freq);
    }
    value as f64 * 1000.0 / freq as f64
}

#[repr(C)]
struct BitmapInfo {
    size: u32,
    width: i32,
    height: i32,
    planes: u16,
    bits: u16,
    compression: u32,
    bytes: u32,
    xppm: i32,
    yppm: i32,
    used: u32,
    important: u32,
    color: u32,
}
#[link(name = "gdi32")]
extern "system" {
    fn CreateCompatibleDC(dc: isize) -> isize;
    fn CreateDIBSection(
        dc: isize,
        info: *const BitmapInfo,
        usage: u32,
        bits: *mut *mut u8,
        section: isize,
        offset: u32,
    ) -> isize;
    fn SelectObject(dc: isize, obj: isize) -> isize;
    fn DeleteObject(obj: isize) -> i32;
    fn DeleteDC(dc: isize) -> i32;
    fn GdiFlush() -> i32;
}
#[link(name = "user32")]
extern "system" {
    fn PrintWindow(w: Win, dc: isize, flags: u32) -> i32;
}
#[link(name = "dwmapi")]
extern "system" {
    fn DwmFlush() -> i32;
}

unsafe fn print(w: Win, newer: bool) -> Option<Picture> {
    let mut response = 0;
    if SendMessageTimeoutW(w, 0, 0, 0, 0x23, 120, &mut response) == 0 {
        return None;
    }
    if newer {
        DwmFlush();
    }
    let outer = rect(w);
    if !valid(outer) {
        return None;
    }
    let info = BitmapInfo {
        size: 40,
        width: outer.width(),
        height: -outer.height(),
        planes: 1,
        bits: 32,
        compression: 0,
        bytes: 0,
        xppm: 0,
        yppm: 0,
        used: 0,
        important: 0,
        color: 0,
    };
    let dc = CreateCompatibleDC(0);
    if dc == 0 {
        return None;
    }
    let mut data = null_mut();
    let bitmap = CreateDIBSection(dc, &info, 0, &mut data, 0, 0);
    if bitmap == 0 {
        DeleteDC(dc);
        return None;
    }
    let old = SelectObject(dc, bitmap);
    // The picture shows the window as it is while it is printed, so its time lies in the middle of that.
    let started = clock();
    let result = if old != 0 && !data.is_null() && PrintWindow(w, dc, 2) != 0 {
        GdiFlush();
        let n = outer.width() as usize * outer.height() as usize * 4;
        let mut pixels = std::slice::from_raw_parts(data, n).to_vec();
        for a in pixels.iter_mut().skip(3).step_by(4) {
            *a = 255;
        }
        let mut pic = Picture { rect: outer, pixels, at: (started + clock()) / 2.0 };
        let inner = frame(w);
        if valid(inner)
            && inner.left >= outer.left
            && inner.right <= outer.right
            && inner.top >= outer.top
            && inner.bottom <= outer.bottom
        {
            let mut crop = Picture::blank(inner, pic.at);
            let stride = inner.width() as usize * 4;
            let offset = (inner.left - outer.left) as usize * 4;
            for (dst, src) in crop.pixels.chunks_exact_mut(stride).zip(
                pic.pixels.chunks_exact(outer.width() as usize * 4).skip((inner.top - outer.top) as usize),
            ) {
                dst.copy_from_slice(&src[offset..offset + stride]);
            }
            pic = crop;
        }
        Some(pic)
    } else {
        None
    };
    SelectObject(dc, old);
    DeleteObject(bitmap);
    DeleteDC(dc);
    result
}

impl Picture {
    fn blank(r: Rect, at: f64) -> Self {
        Self { rect: r, at, pixels: vec![0; r.width() as usize * r.height() as usize * 4] }
    }
    fn overlay(&mut self, top: &Picture) {
        let (a, b) = (self.rect, top.rect);
        for y in a.top.max(b.top)..a.bottom.min(b.bottom) {
            for x in a.left.max(b.left)..a.right.min(b.right) {
                let dst = ((y - a.top) * a.width() + x - a.left) as usize * 4;
                let src = ((y - b.top) * b.width() + x - b.left) as usize * 4;
                let rem = 255 - top.pixels[src + 3] as u16;
                for c in 0..4 {
                    let back = self.pixels[dst + c] as u16 * rem / 255;
                    self.pixels[dst + c] = (back + top.pixels[src + c] as u16).min(255) as u8;
                }
            }
        }
    }
}
pub fn capture(w: Win, after: f64, deadline: Instant) -> Option<Picture> {
    if w == 0 || unsafe { IsWindow(w) == 0 || IsIconic(w) != 0 } {
        return None;
    }
    if after >= clock() {
        let gap = after - clock();
        if gap >= deadline.saturating_duration_since(Instant::now()).as_secs_f64() * 1000.0 {
            return None;
        }
        if gap > 0.0 {
            std::thread::sleep(Duration::from_secs_f64(gap / 1000.0));
        }
    }
    let mut device = None;
    let mut take = |h: Win, since: f64| unsafe {
        let r = frame(h);
        if !valid(r) || Instant::now() >= deadline {
            return None;
        }
        // PW_RENDERFULLCONTENT avoids a GPU session per sample. A surface
        // that prints only black may need compositor capture instead.
        let printed = print(h, since > 0.0);
        if printed.as_ref().is_some_and(|p| p.pixels.chunks_exact(4).any(|c| c[..3] != [0; 3])) {
            return printed;
        }
        if device.is_none() {
            device =
                Device::new(D3D_DRIVER_TYPE_HARDWARE).or_else(|_| Device::new(D3D_DRIVER_TYPE_WARP)).ok();
        }
        let until = deadline.min(Instant::now() + Duration::from_millis(200));
        device.as_ref().and_then(|d| d.wgc(h, r, since, until)).or(printed)
    };
    let mut pic = take(w, after)?;
    if pic.at <= after {
        return None;
    }
    for h in overlays(w).into_iter().rev() {
        if let Some(layer) = take(h, 0.0) {
            let (a, b) = (pic.rect, layer.rect);
            let expanded = Rect {
                left: a.left.min(b.left),
                top: a.top.min(b.top),
                right: a.right.max(b.right),
                bottom: a.bottom.max(b.bottom),
            };
            if !valid(expanded) {
                continue;
            }
            if expanded.width() != a.width() || expanded.height() != a.height() {
                let mut canvas = Picture::blank(expanded, pic.at);
                canvas.overlay(&pic);
                pic = canvas;
            }
            pic.overlay(&layer);
        }
    }
    Some(pic)
}
