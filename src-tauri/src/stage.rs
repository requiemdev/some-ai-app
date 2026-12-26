// The macOS glass behind the webview, and the panel's way in and out.
//
// The webview draws content only and never an edge, so nothing on the page has to line up with the glass frame by frame:
// it sends where the shapes should be once per change, and AppKit animates them there on the curve App.css also uses.
// Everything here runs on the main thread.
use crate::MARGIN;
use objc2_quartz_core::CAMediaTimingFunction;
use std::cell::{Cell, RefCell};
use std::ptr::NonNull;
use tauri_nspanel::objc2::rc::Retained;
use tauri_nspanel::objc2::runtime::AnyObject;
use tauri_nspanel::objc2::{MainThreadMarker, MainThreadOnly, Message, available, msg_send};
use tauri_nspanel::objc2_app_kit::*;
use tauri_nspanel::{NSPoint, NSRect, NSSize};

pub const RESIZE: f64 = 0.45; // --resize in App.css
const OPEN: f64 = 0.4; // as the "shown" animation in App.tsx
const CLOSE: f64 = 0.3; // `screenshot` in lib.rs waits for it
const RADIUS: f64 = 28.0;
// the host is taller than the window ever gets and hangs from its top edge, so resizing the window moves no shape
const DEPTH: f64 = 900.0;

pub type Shape = [f64; 4]; // x, y, width, height from the window's top left

#[derive(Default)]
struct Stage {
    views: Vec<Retained<NSView>>,
    shapes: Vec<Shape>,
    height: f64,
}

thread_local! {
    static STAGE: RefCell<Stage> = RefCell::default();
    // counts the layouts, so the end of one that was overtaken does nothing
    static RUN: Cell<u64> = const { Cell::new(0) };
    // not isVisible, which stays true through the fade out
    static SHOWN: Cell<bool> = const { Cell::new(false) };
}

fn rect([x, y, w, h]: Shape) -> NSRect {
    NSRect::new(NSPoint::new(x, DEPTH - y - h), NSSize::new(w, h))
}

fn hung(window: &NSWindow, height: f64) -> NSRect {
    let f = window.frame();
    NSRect::new(NSPoint::new(f.origin.x, f.origin.y + f.size.height - height), NSSize::new(f.size.width, height))
}

fn still() -> bool {
    NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
}

fn animate(seconds: f64, changes: impl Fn() + 'static, done: impl Fn() + 'static) {
    let changes = block2::RcBlock::new(move |context: NonNull<NSAnimationContext>| {
        let context = unsafe { context.as_ref() };
        context.setDuration(seconds);
        // --ease in App.css
        context.setTimingFunction(Some(&CAMediaTimingFunction::functionWithControlPoints(0.32, 0.72, 0.0, 1.0)));
        changes();
    });
    NSAnimationContext::runAnimationGroup_completionHandler(&changes, Some(&block2::RcBlock::new(done)));
}

fn glass(mtm: MainThreadMarker) -> Retained<NSView> {
    if available!(macos = 26.0) {
        let view = NSGlassEffectView::new(mtm);
        view.setCornerRadius(RADIUS);
        // plain glass is thin enough at the bar's height for the text behind it to compete with the text on it
        view.setTintColor(Some(&NSColor::windowBackgroundColor().colorWithAlphaComponent(0.3)));
        return view.into_super();
    }
    let view = NSVisualEffectView::new(mtm);
    view.setMaterial(NSVisualEffectMaterial::Popover);
    view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
    view.setState(NSVisualEffectState::Active);
    view.setWantsLayer(true);
    unsafe {
        let layer: *mut AnyObject = msg_send![&view, layer];
        let _: () = msg_send![layer, setCornerRadius: RADIUS];
        let _: () = msg_send![layer, setMasksToBounds: true];
    }
    view.into_super()
}

fn build(window: &NSWindow, count: usize) -> Vec<Retained<NSView>> {
    let mtm = MainThreadMarker::new().expect("the main thread");
    let content = window.contentView().expect("the panel has a content view");
    let size = content.bounds().size;
    let frame = NSRect::new(NSPoint::new(0.0, size.height - DEPTH), NSSize::new(size.width, DEPTH));
    let host = NSView::initWithFrame(NSView::alloc(mtm), frame);
    let views: Vec<_> = (0..count).map(|_| glass(mtm)).collect();
    views.iter().for_each(|view| host.addSubview(view));
    // the container is what lets the side buttons' glass flow into the bar's instead of overlapping it
    let host = if available!(macos = 26.0) {
        let container = NSGlassEffectContainerView::initWithFrame(NSGlassEffectContainerView::alloc(mtm), frame);
        container.setContentView(Some(&host));
        container.into_super()
    } else {
        host
    };
    host.setAutoresizingMask(NSAutoresizingMaskOptions::ViewMinYMargin);
    content.addSubview_positioned_relativeTo(&host, NSWindowOrderingMode::Below, None);
    views
}

fn move_to(shapes: &[Shape], seconds: f64, done: impl Fn() + 'static) {
    let views = STAGE.with_borrow(|s| s.views.clone());
    let frames: Vec<_> = shapes.iter().copied().map(rect).collect();
    let set = move |animated: bool| {
        for (view, frame) in views.iter().zip(&frames) {
            if animated { view.animator().setFrame(*frame) } else { view.setFrame(*frame) }
        }
    };
    if seconds > 0.0 {
        animate(seconds, move || set(true), done);
    } else {
        // through a zero-length animation, so one still running stops here rather than carrying on
        animate(0.0, move || set(true), done);
    }
}

pub fn layout(window: &NSWindow, shapes: Vec<Shape>, height: f64) {
    let first = STAGE.with_borrow(|s| s.views.is_empty());
    if first {
        let views = build(window, shapes.len());
        STAGE.with_borrow_mut(|s| s.views = views);
    }
    STAGE.with_borrow_mut(|s| (s.shapes, s.height) = (shapes.clone(), height));
    let run = RUN.get() + 1;
    RUN.set(run);
    // the window never moves with the glass: it makes room before, and gives it back after
    if height > window.frame().size.height {
        window.setFrame_display(hung(window, height), true);
    }
    let seconds = if SHOWN.get() && !first && !still() { RESIZE } else { 0.0 };
    let window = window.retain();
    move_to(&shapes, seconds, move || {
        if RUN.get() == run {
            window.setFrame_display(hung(&window, height), true);
        }
    });
}

pub fn shown() -> bool {
    SHOWN.get()
}

pub fn show(window: &NSWindow) {
    if !SHOWN.replace(true) {
        // still on screen when called back during its fade out: it carries on from there
        if !window.isVisible() {
            window.setAlphaValue(0.0);
            if !still() {
                let (shapes, views) = STAGE.with_borrow(|s| (s.shapes.clone(), s.views.clone()));
                // scaled about the bar's middle, as the page is (`enter` in App.css)
                let (cx, cy) = (window.frame().size.width / 2.0, MARGIN + RADIUS);
                for (view, [x, y, w, h]) in views.iter().zip(&shapes) {
                    // whole points: from a fraction, the glass would settle a fraction off
                    view.setFrame(rect([cx + (x - cx) * 0.96, cy + (y - cy) * 0.96, w * 0.96, h * 0.96].map(f64::round)));
                }
                move_to(&shapes, OPEN, || ());
            }
        }
        let panel = window.retain();
        animate(OPEN, move || panel.animator().setAlphaValue(1.0), || ());
    }
    window.orderFrontRegardless();
    window.makeKeyWindow();
}

pub fn hide(window: &NSWindow) {
    if !SHOWN.replace(false) {
        return;
    }
    let (panel, gone) = (window.retain(), window.retain());
    animate(CLOSE, move || panel.animator().setAlphaValue(0.0), move || {
        if !SHOWN.get() {
            gone.orderOut(None);
        }
    });
}
