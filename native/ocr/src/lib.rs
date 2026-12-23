// Expose the Pruv documents package's OCR entry points (ocr_open, status, close, image, raw) via N-API.
// Generated .pruv code handles decisions and validation. bridge/ocr converts values. This file only loads the generated output.
#![allow(warnings)]
include!(concat!(env!("OUT_DIR"), "/generated.rs"));
