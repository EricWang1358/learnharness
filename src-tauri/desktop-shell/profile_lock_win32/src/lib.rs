#![cfg(windows)]
#![deny(unsafe_op_in_unsafe_fn)]

//! Handle-only bridge for the fixed desktop lease. No raw handle, arbitrary
//! file name, read/write/delete operation, or redirected open leaves this crate.

use std::{
    fs::{File, OpenOptions, TryLockError},
    mem::{align_of, offset_of, size_of},
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            NtCreateFile, FILE_CREATE, FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN,
            FILE_OPEN_NO_RECALL, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
        },
    },
    Win32::{
        Foundation::{
            HANDLE, INVALID_HANDLE_VALUE, NTSTATUS, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE,
            STATUS_DELETE_PENDING, STATUS_FILE_DELETED, STATUS_FILE_IS_A_DIRECTORY,
            STATUS_IO_REPARSE_TAG_NOT_HANDLED, STATUS_NOT_A_DIRECTORY, STATUS_NO_SUCH_FILE,
            STATUS_OBJECT_NAME_COLLISION, STATUS_OBJECT_NAME_NOT_FOUND,
            STATUS_REPARSE_POINT_ENCOUNTERED, STATUS_SUCCESS, UNICODE_STRING,
        },
        Storage::FileSystem::{
            FileAttributeTagInfo, FileIdInfo, FileStandardInfo, GetDriveTypeW,
            GetFileInformationByHandleEx, GetFileType, GetFinalPathNameByHandleW,
            GetVolumeNameForVolumeMountPointW, QueryDosDeviceW, FILE_ATTRIBUTE_DEVICE,
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_OFFLINE,
            FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS, FILE_ATTRIBUTE_RECALL_ON_OPEN,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_ATTRIBUTE_UNPINNED,
            FILE_ATTRIBUTE_VIRTUAL, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_NO_RECALL,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_ID_INFO, FILE_NAME_NORMALIZED,
            FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_STANDARD_INFO,
            FILE_TRAVERSE, FILE_TYPE_DISK, GETFINALPATHNAMEBYHANDLE_FLAGS, SYNCHRONIZE,
            VOLUME_NAME_GUID, VOLUME_NAME_NT,
        },
        System::IO::IO_STATUS_BLOCK,
    },
};

pub const LOCK_NAME: &str = "desktop-instance.lock";

// GetDriveTypeW return code from WinBase.h.
const DRIVE_FIXED: u32 = 3;
// IO_STATUS_BLOCK.Information outcomes (not create dispositions).
const FILE_OPENED: usize = 1;
const FILE_CREATED: usize = 2;
const DIRECTORY_ACCESS: u32 = FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE;
// FILE_TRAVERSE makes directory opens participate in sharing checks; not
// merely a metadata request. No handle here requests or shares delete access.
const DIRECTORY_SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;
const UNSUITABLE_ATTRIBUTES: u32 = FILE_ATTRIBUTE_DEVICE
    | FILE_ATTRIBUTE_OFFLINE
    | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
    | FILE_ATTRIBUTE_RECALL_ON_OPEN
    | FILE_ATTRIBUTE_REPARSE_POINT
    | FILE_ATTRIBUTE_UNPINNED
    | FILE_ATTRIBUTE_VIRTUAL;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidPath,
    UnsafeEntry,
    Changed,
    NotFound,
    Exists,
    Io,
    Busy,
}

#[derive(Eq, PartialEq)]
struct FileId {
    volume: u64,
    id: [u8; 16],
}

#[derive(Eq, PartialEq)]
struct DriveBinding {
    guid: [u8; 36],
    device: String,
}

pub struct Basename(Vec<u16>);

impl Basename {
    pub fn new(units: &[u16]) -> Result<Self, Error> {
        if units.is_empty()
            || units.len() > 255
            || units.first() == Some(&u16::from(b' '))
            || units
                .last()
                .is_some_and(|&c| c == u16::from(b'.') || c == u16::from(b' '))
            || units.iter().any(|&c| {
                c < 32
                    || c == 127
                    || b"\\/:<>\"|?*"
                        .iter()
                        .copied()
                        .map(u16::from)
                        .any(|b| b == c)
            })
        {
            return Err(Error::InvalidPath);
        }
        let name = String::from_utf16(units).map_err(|_| Error::InvalidPath)?;
        let (stem, _) = name.split_once('.').unwrap_or((&name, ""));
        let stem = stem.trim_end_matches(' ').to_ascii_uppercase();
        let dos_numbered = stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            });
        if dos_numbered
            || matches!(
                stem.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            )
        {
            return Err(Error::InvalidPath);
        }
        Ok(Self(units.to_vec()))
    }
}

pub struct Directory {
    file: File,
    identity: FileId,
    root: Option<DriveBinding>,
}

impl Directory {
    pub fn open_local_drive(letter: u8) -> Result<Self, Error> {
        if !letter.is_ascii_alphabetic() {
            return Err(Error::InvalidPath);
        }
        let letter = letter.to_ascii_uppercase();
        let (binding, root_name) = drive_binding(letter)?;
        // Only the verified mount-manager GUID root is actually opened;
        // never traverse a substituted DOS path or raw NT device string.
        let file = OpenOptions::new()
            .access_mode(DIRECTORY_ACCESS)
            .share_mode(DIRECTORY_SHARE)
            .custom_flags(
                FILE_FLAG_BACKUP_SEMANTICS
                    | FILE_FLAG_OPEN_REPARSE_POINT
                    | FILE_FLAG_OPEN_NO_RECALL,
            )
            .open(Path::new(&root_name))
            .map_err(|_| Error::Io)?;
        let identity = file_id(&file, Kind::Directory)?;
        let guid = parse_volume_guid(&final_path(&file, VOLUME_NAME_GUID)?)?;
        let device = final_path(&file, VOLUME_NAME_NT)?;
        if guid != binding.guid
            || !device
                .strip_suffix('\\')
                .unwrap_or(&device)
                .eq_ignore_ascii_case(&binding.device)
            || drive_binding(letter)?.0 != binding
        {
            return Err(Error::Changed);
        }
        Ok(Self {
            file,
            identity,
            root: Some(binding),
        })
    }

    pub fn open_child(&self, name: &Basename) -> Result<Self, Error> {
        let file = open_relative(&self.file, name, Kind::Directory, OpenMode::Existing)?;
        let identity = self.same_volume(&file, Kind::Directory)?;
        Ok(Self {
            file,
            identity,
            root: None,
        })
    }

    pub fn confirm_same_directory(&self, current: &Self) -> Result<(), Error> {
        if self.root != current.root
            || self.identity != current.identity
            || self.identity != file_id(&self.file, Kind::Directory)?
            || current.identity != file_id(&current.file, Kind::Directory)?
        {
            return Err(Error::Changed);
        }
        Ok(())
    }

    pub fn lock_sentinel(&self) -> Result<LockedSentinel, Error> {
        let file = match self.sentinel(OpenMode::Existing) {
            Ok(file) => file,
            Err(Error::NotFound) => match self.sentinel(OpenMode::CreateNew) {
                Err(Error::Exists) => self.sentinel(OpenMode::Existing)?,
                attempt => attempt?,
            },
            Err(other) => return Err(other),
        };
        let identity = self.same_volume(&file, Kind::Sentinel)?;
        match file.try_lock() {
            Ok(()) => Ok(LockedSentinel { file, identity }),
            Err(TryLockError::WouldBlock) => Err(Error::Busy),
            Err(_) => Err(Error::Io),
        }
    }

    fn sentinel(&self, mode: OpenMode) -> Result<File, Error> {
        let name = Basename::new(&LOCK_NAME.encode_utf16().collect::<Vec<_>>())?;
        open_relative(&self.file, &name, Kind::Sentinel, mode)
    }

    fn same_volume(&self, file: &File, kind: Kind) -> Result<FileId, Error> {
        let identity = file_id(file, kind)?;
        if self.identity.volume != identity.volume {
            return Err(Error::UnsafeEntry);
        }
        Ok(identity)
    }
}

pub struct LockedSentinel {
    file: File,
    identity: FileId,
}

impl LockedSentinel {
    pub fn confirm_name(&self, directory: &Directory) -> Result<(), Error> {
        let named = match directory.sentinel(OpenMode::Existing) {
            Err(Error::NotFound) => return Err(Error::Changed),
            result => result?,
        };
        if self.identity != directory.same_volume(&self.file, Kind::Sentinel)?
            || self.identity != directory.same_volume(&named, Kind::Sentinel)?
        {
            return Err(Error::Changed);
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Directory,
    Sentinel,
}

#[derive(Clone, Copy)]
enum OpenMode {
    Existing,
    CreateNew,
}

fn drive_binding(letter: u8) -> Result<(DriveBinding, String), Error> {
    let letter = u16::from(letter);
    let root = [letter, u16::from(b':'), u16::from(b'\\'), 0];
    let dos = [root[0], root[1], 0];
    // SAFETY: root is a generated four-unit NUL-terminated UTF-16 drive
    // string. Win32 borrows it synchronously and returns a scalar type.
    if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
        return Err(Error::UnsafeEntry);
    }

    let mut mappings = [0_u16; 512];
    // SAFETY: dos is exactly the NUL-terminated drive name without a slash.
    // Win32 borrows it synchronously and can write at most 512 UTF-16 units
    // to the aligned output buffer. Validate the returned count first.
    let n = unsafe { QueryDosDeviceW(dos.as_ptr(), mappings.as_mut_ptr(), mappings.len() as u32) }
        as usize;
    let output = mappings.get(..n).ok_or(Error::UnsafeEntry)?;
    let end = output
        .iter()
        .position(|&c| c == 0)
        .ok_or(Error::UnsafeEntry)?;
    if output[end..].iter().any(|&c| c != 0) {
        return Err(Error::UnsafeEntry);
    }
    let device = String::from_utf16(&output[..end])
        .map_err(|_| Error::UnsafeEntry)?
        .to_ascii_uppercase();
    let leaf = device.strip_prefix(r"\DEVICE\").ok_or(Error::UnsafeEntry)?;
    if leaf.is_empty()
        || !leaf
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(Error::UnsafeEntry);
    }

    let mut volume = [0_u16; 50];
    // SAFETY: root is the generated NUL-terminated drive root. The output
    // is the documented 50 UTF-16 unit bound for a volume GUID path. No
    // partially filled buffer is interpreted unless the call succeeds.
    let ok = unsafe {
        GetVolumeNameForVolumeMountPointW(root.as_ptr(), volume.as_mut_ptr(), volume.len() as u32)
    };
    if ok == 0 {
        return Err(Error::UnsafeEntry);
    }
    let end = volume
        .iter()
        .position(|&c| c == 0)
        .ok_or(Error::UnsafeEntry)?;
    let root_name = String::from_utf16(&volume[..end]).map_err(|_| Error::UnsafeEntry)?;
    let guid = parse_volume_guid(&root_name)?;
    Ok((DriveBinding { guid, device }, root_name))
}

fn final_path(file: &File, form: GETFINALPATHNAMEBYHANDLE_FLAGS) -> Result<String, Error> {
    let mut path = [0_u16; 80];
    // SAFETY: file owns a live handle borrowed for the call. The output is
    // capacity 80 UTF-16 units. An oversized required count or failure is
    // rejected before slicing or using the string.
    let n = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            path.as_mut_ptr(),
            path.len() as u32,
            form | FILE_NAME_NORMALIZED,
        )
    } as usize;
    if n == 0 || n >= path.len() || path[n] != 0 {
        return Err(Error::UnsafeEntry);
    }
    String::from_utf16(&path[..n]).map_err(|_| Error::UnsafeEntry)
}

fn parse_volume_guid(name: &str) -> Result<[u8; 36], Error> {
    let guid = name
        .strip_prefix(r"\\?\Volume{")
        .and_then(|s| s.strip_suffix("}\\"))
        .ok_or(Error::UnsafeEntry)?;
    let mut guid: [u8; 36] = guid.as_bytes().try_into().map_err(|_| Error::UnsafeEntry)?;
    for (i, c) in guid.iter_mut().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if *c != b'-' {
                return Err(Error::UnsafeEntry);
            }
        } else if !c.is_ascii_hexdigit() {
            return Err(Error::UnsafeEntry);
        } else {
            *c = c.to_ascii_uppercase();
        }
    }
    Ok(guid)
}

fn open_relative(
    parent: &File,
    name: &Basename,
    kind: Kind,
    mode: OpenMode,
) -> Result<File, Error> {
    let mut units = name.0.clone();
    let bytes = (units.len() * size_of::<u16>()) as u16;
    let name = UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: units.as_mut_ptr(),
    };
    let attrs = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle(),
        ObjectName: &name,
        Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        SecurityDescriptor: null(),
        SecurityQualityOfService: null(),
    };
    let (options, access, share, attributes) = match kind {
        Kind::Directory => (FILE_DIRECTORY_FILE, DIRECTORY_ACCESS, DIRECTORY_SHARE, 0),
        // FILE_GENERIC_READ includes SYNCHRONIZE and permits a byte lock
        // without granting content write or letting writers delete the name.
        Kind::Sentinel => (
            FILE_NON_DIRECTORY_FILE,
            FILE_GENERIC_READ,
            FILE_SHARE_READ,
            FILE_ATTRIBUTE_NORMAL,
        ),
    };
    let (disposition, outcome) = match mode {
        OpenMode::Existing => (FILE_OPEN, FILE_OPENED),
        OpenMode::CreateNew => (FILE_CREATE, FILE_CREATED),
    };
    let mut handle: HANDLE = null_mut();
    let mut status_block = IO_STATUS_BLOCK::default();
    // SAFETY: the verified directory handle is borrowed and owned by parent.
    // A single counted basename (<=510 bytes) and its repr(C) attributes
    // live through this synchronous call. Both output slots are aligned and
    // writable. No inheritance, callbacks, EA, or custom descriptor. Read
    // outputs only after documented STATUS_SUCCESS.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access,
            &attrs,
            &mut status_block,
            null(),
            attributes,
            share,
            disposition,
            options | FILE_OPEN_NO_RECALL | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            null(),
            0,
        )
    };
    if status != STATUS_SUCCESS {
        return Err(classify_open(status));
    }
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(Error::Io);
    }
    // SAFETY: on success this is a newly owned, non-invalid handle. It has
    // no other Rust owner. File closes it even if result validation fails.
    let file = unsafe { File::from_raw_handle(handle) };
    if status_block.Information != outcome {
        return Err(Error::Io);
    }
    Ok(file)
}

fn classify_open(status: NTSTATUS) -> Error {
    match status {
        STATUS_OBJECT_NAME_NOT_FOUND | STATUS_NO_SUCH_FILE => Error::NotFound,
        STATUS_OBJECT_NAME_COLLISION => Error::Exists,
        STATUS_NOT_A_DIRECTORY
        | STATUS_FILE_IS_A_DIRECTORY
        | STATUS_IO_REPARSE_TAG_NOT_HANDLED
        | STATUS_REPARSE_POINT_ENCOUNTERED => Error::UnsafeEntry,
        STATUS_DELETE_PENDING | STATUS_FILE_DELETED => Error::Changed,
        // Sharing/access failure is distinct from an actual occupied lock.
        _ => Error::Io,
    }
}

// The two C BOOLEANs are bytes. Validate them without letting an unusual
// output bit pattern create an invalid Rust bool.
#[repr(C)]
#[derive(Default)]
struct StandardInfo {
    allocation: i64,
    length: i64,
    links: u32,
    pending: u8,
    directory: u8,
}
const _: () = {
    assert!(size_of::<StandardInfo>() == size_of::<FILE_STANDARD_INFO>());
    assert!(align_of::<StandardInfo>() == align_of::<FILE_STANDARD_INFO>());
    assert!(offset_of!(StandardInfo, links) == offset_of!(FILE_STANDARD_INFO, NumberOfLinks));
    assert!(offset_of!(StandardInfo, pending) == offset_of!(FILE_STANDARD_INFO, DeletePending));
    assert!(offset_of!(StandardInfo, directory) == offset_of!(FILE_STANDARD_INFO, Directory));
};

fn file_id(file: &File, kind: Kind) -> Result<FileId, Error> {
    let handle = file.as_raw_handle();
    // SAFETY: file owns the live borrowed handle through this scalar query.
    if unsafe { GetFileType(handle) } != FILE_TYPE_DISK {
        return Err(Error::UnsafeEntry);
    }
    let mut attributes = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: the handle is live; the aligned output object's exact C ABI
    // size matches FileAttributeTagInfo. Check successful BOOL before use.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileAttributeTagInfo,
            (&mut attributes as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(Error::Io);
    }
    let directory = matches!(kind, Kind::Directory);
    if attributes.FileAttributes & UNSUITABLE_ATTRIBUTES != 0
        || attributes.ReparseTag != 0
        || (attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
    {
        return Err(Error::UnsafeEntry);
    }

    let mut standard = StandardInfo::default();
    // SAFETY: the still-live handle is borrowed. StandardInfo has the
    // checked FileStandardInfo C layout and full output buffer size.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            (&mut standard as *mut StandardInfo).cast(),
            size_of::<StandardInfo>() as u32,
        )
    };
    if ok == 0 {
        return Err(Error::Io);
    }
    if standard.pending != 0 {
        return Err(Error::Changed);
    }
    if standard.directory != u8::from(directory) || (!directory && standard.links != 1) {
        return Err(Error::UnsafeEntry);
    }

    let mut identity = FILE_ID_INFO::default();
    // SAFETY: the still-live handle is borrowed. The exact repr(C)
    // FILE_ID_INFO object and size match FileIdInfo; no retained pointers.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&mut identity as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(Error::Io);
    }
    if identity.VolumeSerialNumber == 0 || identity.FileId.Identifier == [0; 16] {
        return Err(Error::UnsafeEntry);
    }
    Ok(FileId {
        volume: identity.VolumeSerialNumber,
        id: identity.FileId.Identifier,
    })
}
