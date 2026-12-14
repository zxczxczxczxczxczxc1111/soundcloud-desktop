use webview2_com::{
    take_pwstr, ContextMenuRequestedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2ContextMenuItemCollection,
        ICoreWebView2ContextMenuRequestedEventArgs, ICoreWebView2_11,
        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR,
        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SUBMENU,
    },
};
use windows::core::{Interface, Result};

pub fn install(core: &ICoreWebView2) -> Result<()> {
    install_or_disable(install_filter(core), || unsafe {
        core.Settings()?.SetAreDefaultContextMenusEnabled(false)
    })
}

fn install_or_disable(
    registration: Result<()>,
    disable: impl FnOnce() -> Result<()>,
) -> Result<()> {
    registration.or_else(|error| {
        eprintln!("Не удалось установить фильтр контекстного меню WebView2 ({error}). Отключаю стандартное меню.");
        disable()
    })
}

fn install_filter(core: &ICoreWebView2) -> Result<()> {
    let core: ICoreWebView2_11 = core.cast()?;
    let handler = ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
        if let Some(args) = args {
            show_if_filtered(
                |handled| unsafe { args.SetHandled(handled) },
                || filter(&args),
            )?;
        }
        Ok(())
    }));
    // The WebView owns this subscription until its controller closes.
    let mut token = 0;
    unsafe { core.add_ContextMenuRequested(&handler, &mut token) }
}

fn show_if_filtered<E>(
    mut set_handled: impl FnMut(bool) -> std::result::Result<(), E>,
    filter: impl FnOnce() -> std::result::Result<bool, E>,
) -> std::result::Result<(), E> {
    set_handled(true)?;
    // If reading or removing items fails, don't show an incompletely filtered menu.
    if matches!(filter(), Ok(true)) {
        set_handled(false)?;
    }
    Ok(())
}

fn filter(args: &ICoreWebView2ContextMenuRequestedEventArgs) -> Result<bool> {
    unsafe {
        let target = args.ContextMenuTarget()?;
        let mut editable = Default::default();
        target.IsEditable(&mut editable)?;
        if !editable.as_bool() {
            let mut selected = Default::default();
            target.HasSelection(&mut selected)?;
            if !selected.as_bool() {
                return Ok(false);
            }
        }
        filter_items(&args.MenuItems()?, editable.as_bool())
    }
}

fn filter_items(items: &ICoreWebView2ContextMenuItemCollection, editable: bool) -> Result<bool> {
    unsafe {
        let mut count = 0;
        items.Count(&mut count)?;
        let mut entries = Vec::new();
        for index in 0..count {
            let item = items.GetValueAtIndex(index)?;
            let mut kind = Default::default();
            item.Kind(&mut kind)?;
            if kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR {
                entries.push(Entry::Separator);
                continue;
            }
            let mut name = Default::default();
            item.Name(&mut name)?;
            let name = take_pwstr(name);
            let keep = match kind {
                COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND => text_command(&name, editable),
                COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SUBMENU if editable && name == "spellCheck" => {
                    filter_items(&item.Children()?, true)?
                }
                _ => false,
            };
            entries.push(if keep { Entry::Keep } else { Entry::Remove });
        }
        let keep = retained_entries(&entries);
        if !keep.contains(&true) {
            return Ok(false);
        }
        for (index, keep) in keep.into_iter().enumerate().rev() {
            if !keep {
                items.RemoveValueAtIndex(index as u32)?;
            }
        }
        Ok(true)
    }
}

fn text_command(name: &str, editable: bool) -> bool {
    // WebView2 supplies stable command names separately from the translated labels.
    name == "copy"
        || editable
            && matches!(
                name,
                "undo"
                    | "redo"
                    | "cut"
                    | "paste"
                    | "pasteAsPlainText"
                    | "pasteAndMatchStyle"
                    | "delete"
                    | "selectAll"
                    | "spellCheck"
                    | "addToDictionary"
            )
}

enum Entry {
    Keep,
    Separator,
    Remove,
}

fn retained_entries(entries: &[Entry]) -> Vec<bool> {
    let mut keep = vec![false; entries.len()];
    let mut previous_command = false;
    let mut separator = None;
    for (index, entry) in entries.iter().enumerate() {
        match entry {
            Entry::Keep => {
                if let Some(separator) = separator.take() {
                    keep[separator] = true;
                }
                keep[index] = true;
                previous_command = true;
            }
            Entry::Separator if previous_command && separator.is_none() => separator = Some(index),
            _ => {}
        }
    }
    keep
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::{E_ACCESSDENIED, E_FAIL, E_NOINTERFACE};

    #[test]
    fn default_menu_is_disabled_only_if_the_filter_could_not_be_installed() {
        install_or_disable(Ok(()), || panic!("the filter needs the default menu")).unwrap();
        for error in [E_NOINTERFACE, E_FAIL] {
            let mut disabled = false;
            install_or_disable(Err(error.into()), || {
                disabled = true;
                Ok(())
            })
            .unwrap();
            assert!(disabled);
        }
    }

    #[test]
    fn reports_an_error_when_disabling_the_default_menu_also_fails() {
        let error = install_or_disable(Err(E_NOINTERFACE.into()), || Err(E_ACCESSDENIED.into()))
            .unwrap_err();
        assert_eq!(error.code(), E_ACCESSDENIED);
    }

    #[test]
    fn editors_keep_text_commands_and_selections_only_keep_copy() {
        for command in [
            "cut",
            "paste",
            "pasteAsPlainText",
            "undo",
            "redo",
            "delete",
            "selectAll",
            "spellCheck",
        ] {
            assert!(text_command(command, true));
            assert!(!text_command(command, false));
        }
        for editable in [false, true] {
            assert!(text_command("copy", editable));
            for command in [
                "back",
                "forward",
                "reload",
                "refresh",
                "inspect",
                "openLinkInNewWindow",
                "copyImage",
            ] {
                assert!(!text_command(command, editable));
            }
        }
    }

    #[test]
    fn drops_leading_trailing_and_duplicate_separators() {
        use Entry::*;
        assert_eq!(
            retained_entries(&[Separator, Remove, Separator]),
            [false; 3]
        );
        assert_eq!(
            retained_entries(&[Separator, Keep, Remove, Separator]),
            [false, true, false, false]
        );
        assert_eq!(
            retained_entries(&[Keep, Separator, Remove, Separator, Keep]),
            [true, true, false, false, true]
        );
    }

    #[test]
    fn only_a_successfully_filtered_nonempty_menu_is_shown() {
        for (result, expected) in [
            (Ok(true), vec![true, false]),
            (Ok(false), vec![true]),
            (Err(()), vec![true]),
        ] {
            let mut calls = Vec::new();
            show_if_filtered(
                |handled| {
                    calls.push(handled);
                    Ok::<_, ()>(())
                },
                || result,
            )
            .unwrap();
            assert_eq!(calls, expected);
        }
        assert_eq!(
            show_if_filtered(
                |_| Err("unavailable"),
                || panic!("the filter should not run")
            ),
            Err("unavailable")
        );
    }
}
