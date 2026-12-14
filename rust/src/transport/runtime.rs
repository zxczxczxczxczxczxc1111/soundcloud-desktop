use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read},
    os::windows::{
        ffi::OsStringExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use windows::Win32::{
    System::Com::CoTaskMemFree,
    UI::Shell::{FOLDERID_ProgramFiles, SHGetKnownFolderPath, KF_FLAG_DEFAULT},
};

use windows_sys::Win32::{
    Security::Cryptography::{
        BCryptCreateHash, BCryptDestroyHash, BCryptFinishHash, BCryptHashData, BCRYPT_HASH_HANDLE,
        BCRYPT_SHA256_ALG_HANDLE,
    },
    Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ},
};

// Официальный подписанный Node.js 24.22.1 для Windows x64, используемый текущим пакетом.
const EXPECTED: &str = match option_env!("VOLNA_NODE_SHA256") {
    Some(value) => value,
    None => "D702DAA815EABBFF763C7D3808E235CF031CF2CA70211B56847BC72F51E240E5",
};

pub(super) struct Node {
    pub(super) path: PathBuf,
    // Удерживаем именно проверенный файл открытым без записи и удаления до запуска.
    _verified: Option<File>,
}

pub(super) fn select(package: &Path) -> io::Result<Node> {
    select_with_hash(package, EXPECTED)
}

pub(super) fn bundled(package: &Path) -> io::Result<Node> {
    let runtime = package.join("runtime");
    let path = runtime.join("node.exe");
    let verified = verified_node(&runtime, &path, EXPECTED)?;
    Ok(Node {
        path,
        _verified: Some(verified),
    })
}

fn select_with_hash(package: &Path, expected: &str) -> io::Result<Node> {
    let runtime = package.join("runtime");
    let candidate = runtime.join("node.exe");
    if let Ok(verified) = verified_node(&runtime, &candidate, expected) {
        return Ok(Node {
            path: candidate,
            _verified: Some(verified),
        });
    }
    Ok(Node {
        path: system_node()?,
        _verified: None,
    })
}

fn system_node() -> io::Result<PathBuf> {
    let folder = unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, None) }
        .map_err(io::Error::other)?;
    let program_files = unsafe { OsString::from_wide(folder.as_wide()) };
    unsafe { CoTaskMemFree(Some(folder.0.cast())) };
    Ok(PathBuf::from(program_files).join("nodejs").join("node.exe"))
}

fn verified_node(runtime: &Path, candidate: &Path, expected: &str) -> io::Result<File> {
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(io::Error::other("Invalid runtime SHA-256"));
    }
    let redirect = |path| -> io::Result<bool> {
        Ok(fs::symlink_metadata(path)?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    };
    if redirect(runtime)? || redirect(candidate)? {
        return Err(io::Error::other("Redirected runtime path"));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(candidate)?;
    if !file.metadata()?.is_file() || fs::canonicalize(candidate)? != candidate {
        return Err(io::Error::other("Redirected runtime path"));
    }
    let digest = sha256(&mut file)?;
    let hex = b"0123456789abcdef";
    let matches = digest
        .iter()
        .zip(expected.as_bytes().as_chunks::<2>().0)
        .all(|(&byte, want)| {
            [hex[(byte >> 4) as usize], hex[(byte & 15) as usize]].eq_ignore_ascii_case(want)
        });
    if !matches {
        return Err(io::Error::other("Runtime SHA-256 mismatch"));
    }
    Ok(file)
}

struct Hash(BCRYPT_HASH_HANDLE);

impl Drop for Hash {
    fn drop(&mut self) {
        unsafe { BCryptDestroyHash(self.0) };
    }
}

fn sha256(input: &mut impl Read) -> io::Result<[u8; 32]> {
    let check = |status| {
        if status == 0 {
            Ok(())
        } else {
            Err(io::Error::other("Windows SHA-256 failed"))
        }
    };
    let mut handle = null_mut();
    check(unsafe {
        BCryptCreateHash(
            BCRYPT_SHA256_ALG_HANDLE,
            &mut handle,
            null_mut(),
            0,
            null(),
            0,
            0,
        )
    })?;
    let hash = Hash(handle);
    let mut buffer = [0; 64 * 1024];
    loop {
        let length = input.read(&mut buffer)?;
        if length == 0 {
            break;
        }
        check(unsafe { BCryptHashData(hash.0, buffer.as_ptr(), length as u32, 0) })?;
    }
    let mut result = [0; 32];
    check(unsafe { BCryptFinishHash(hash.0, result.as_mut_ptr(), result.len() as u32, 0) })?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_only_the_verified_bundled_runtime() {
        use std::{
            env,
            time::{SystemTime, UNIX_EPOCH},
        };
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let package =
            env::temp_dir().join(format!("sc-runtime-test-{}-{unique}", std::process::id()));
        fs::create_dir(&package).unwrap();
        let package = package.canonicalize().unwrap();
        let runtime = package.join("runtime");
        fs::create_dir(&runtime).unwrap();
        let candidate = runtime.join("node.exe");
        let expected = "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD";
        assert_eq!(
            select_with_hash(&package, expected).unwrap().path,
            system_node().unwrap()
        );
        fs::write(&candidate, b"abc").unwrap();
        {
            let selected = select_with_hash(&package, expected).unwrap();
            assert_eq!(selected.path, candidate);
            assert!(selected._verified.is_some());
            assert!(OpenOptions::new().write(true).open(&candidate).is_err());
        }
        fs::write(&candidate, b"tampered").unwrap();
        assert_eq!(
            select_with_hash(&package, expected).unwrap().path,
            system_node().unwrap()
        );
        fs::remove_file(candidate).unwrap();
        fs::remove_dir(runtime).unwrap();
        fs::remove_dir(package).unwrap();
    }
}
