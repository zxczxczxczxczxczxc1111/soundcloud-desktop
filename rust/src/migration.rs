use crate::{platform::legacy, transport};
use std::{env, path::Path};

pub fn finish_pending(root: &Path) {
    let exe = env::current_exe().and_then(|path| path.canonicalize());
    if let Some(package) = exe.as_deref().ok().and_then(Path::parent) {
        if !transport::import_legacy(package, None, root).unwrap_or(false) {
            eprintln!("Не удалось завершить очистку после переноса библиотеки");
        }
    }
}

// Вызывается под общей блокировкой профиля, до запуска библиотеки и WebView.
pub fn prepare(root: &Path) -> Option<&'static str> {
    let exe = env::current_exe()
        .and_then(|path| path.canonicalize())
        .ok()?;
    let package = exe.parent()?;
    // Уже проверенная копия может оставаться после аварии, даже если исходник перенесён.
    match root.join("LegacyImportPendingV1.json").try_exists() {
        Ok(true) => {
            return Some(
                if transport::import_legacy(package, None, root).unwrap_or(false) {
                    "copied"
                } else {
                    "failed"
                },
            )
        }
        Err(_) => return Some("failed"),
        Ok(false) => {}
    }
    let source = match legacy::find(root, package) {
        Ok(source) => source?,
        Err(_) => return Some("failed"),
    };
    let source_guard = match legacy::hold(&source) {
        Ok(guard) => guard,
        Err("busy") => return Some("busy"),
        Err(_) => return Some("failed"),
    };
    Some(
        if transport::import_legacy(package, Some((&source, &source_guard)), root).unwrap_or(false)
        {
            "copied"
        } else {
            "failed"
        },
    )
}
