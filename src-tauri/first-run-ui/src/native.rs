use std::path::PathBuf;

use crate::{
    flow::{Action, Dialog},
    Refusal,
};

const TITLE: &str = "LearnHarness DSH · 首次启动";
const MESSAGE: &str = "可以一次导入旧课、已完成的学习进度和笔记索引，作为只读档案。笔记正文不会导入。之后的新课使用 DSH。关闭此窗口不会保存选择。";
const IMPORT: &str = "导入旧资料一次";
const SKIP: &str = "不导入，直接开始 DSH";
const CLOSE: &str = "关闭，尚未选择";
const PICK: &str = "选择旧 LearnHarness 的 data 文件夹";

pub(super) struct DesktopDialog;

impl Dialog for DesktopDialog {
    fn choose(&mut self) -> Result<Action, Refusal> {
        platform::choose()
    }

    fn pick_folder(&mut self) -> Result<Option<PathBuf>, Refusal> {
        platform::pick_folder()
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use gtk::prelude::{
        ContainerExt, DialogExt, FileChooserExt, GtkWindowExt, NativeDialogExt, WidgetExt,
    };

    const IMPORT_ID: gtk::ResponseType = gtk::ResponseType::Other(17);
    const SKIP_ID: gtk::ResponseType = gtk::ResponseType::Other(18);

    fn ready() -> Result<(), Refusal> {
        if gtk::is_initialized_main_thread() || (!gtk::is_initialized() && gtk::init().is_ok()) {
            Ok(())
        } else {
            Err(Refusal::DialogUnavailable)
        }
    }

    pub(super) fn choose() -> Result<Action, Refusal> {
        ready()?;
        let dialog = gtk::Dialog::builder()
            .title(TITLE)
            .modal(true)
            .resizable(false)
            .build();
        let description = gtk::Label::builder()
            .label(MESSAGE)
            .wrap(true)
            .max_width_chars(54)
            .margin_top(16)
            .margin_bottom(16)
            .margin_start(16)
            .margin_end(16)
            .build();
        dialog.content_area().add(&description);
        dialog.add_button(CLOSE, gtk::ResponseType::Cancel);
        dialog.add_button(SKIP, SKIP_ID);
        dialog.add_button(IMPORT, IMPORT_ID);
        dialog.set_default_response(gtk::ResponseType::Cancel);
        dialog.show_all();
        let response = dialog.run();
        dialog.close();
        Ok(decode(response))
    }

    pub(super) fn pick_folder() -> Result<Option<PathBuf>, Refusal> {
        ready()?;
        let dialog = gtk::FileChooserNative::new(
            Some(PICK),
            None::<&gtk::Window>,
            gtk::FileChooserAction::SelectFolder,
            Some("选择文件夹"),
            Some("取消"),
        );
        dialog.set_modal(true);
        dialog.set_local_only(true);
        dialog.set_select_multiple(false);
        dialog.set_create_folders(false);
        Ok((dialog.run() == gtk::ResponseType::Accept)
            .then(|| dialog.filename())
            .flatten())
    }

    fn decode(id: gtk::ResponseType) -> Action {
        match id {
            IMPORT_ID => Action::Import,
            SKIP_ID => Action::Skip,
            _ => Action::Close,
        }
    }

    #[test]
    fn only_our_button_ids_accept_a_decision() {
        assert_eq!(decode(IMPORT_ID), Action::Import);
        assert_eq!(decode(SKIP_ID), Action::Skip);
        for id in [
            gtk::ResponseType::Cancel,
            gtk::ResponseType::DeleteEvent,
            gtk::ResponseType::Close,
            gtk::ResponseType::None,
            gtk::ResponseType::Ok,
            gtk::ResponseType::Yes,
            gtk::ResponseType::No,
            gtk::ResponseType::Other(99),
        ] {
            assert_eq!(decode(id), Action::Close);
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult};

    pub(super) fn choose() -> Result<Action, Refusal> {
        // The first custom label is the default on this locked backend.
        let response = MessageDialog::new()
            .set_title(TITLE)
            .set_description(MESSAGE)
            .set_buttons(MessageButtons::YesNoCancelCustom(
                CLOSE.to_owned(),
                IMPORT.to_owned(),
                SKIP.to_owned(),
            ))
            .show();
        Ok(decode(response))
    }

    pub(super) fn pick_folder() -> Result<Option<PathBuf>, Refusal> {
        Ok(FileDialog::new()
            .set_title(PICK)
            .set_can_create_directories(false)
            .pick_folder())
    }

    fn decode(response: MessageDialogResult) -> Action {
        match response {
            MessageDialogResult::Custom(label) if label == IMPORT => Action::Import,
            MessageDialogResult::Custom(label) if label == SKIP => Action::Skip,
            _ => Action::Close,
        }
    }

    #[test]
    fn only_our_custom_labels_accept_a_decision() {
        assert_eq!(
            decode(MessageDialogResult::Custom(IMPORT.to_owned())),
            Action::Import
        );
        assert_eq!(
            decode(MessageDialogResult::Custom(SKIP.to_owned())),
            Action::Skip
        );
        for response in [
            MessageDialogResult::Cancel,
            MessageDialogResult::Yes,
            MessageDialogResult::No,
            MessageDialogResult::Ok,
            MessageDialogResult::Custom(CLOSE.to_owned()),
            MessageDialogResult::Custom("unknown".to_owned()),
        ] {
            assert_eq!(decode(response), Action::Close);
        }
    }
}
