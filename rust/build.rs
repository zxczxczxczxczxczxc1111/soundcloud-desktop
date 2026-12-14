use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    let output = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo provides OUT_DIR"));
    let resource = output.join("soundcloud.res");
    for path in [
        "soundcloud.rc",
        "../assets/icons/soundcloud-win.ico",
        "tools",
        "src",
        "../src",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }

    let status = Command::new(resource_compiler())
        .arg("/nologo")
        .arg("/fo")
        .arg(&resource)
        .arg("soundcloud.rc")
        .status()
        .expect("Windows SDK resource compiler is required to build the window icon");
    assert!(status.success(), "Could not compile the SoundCloud icon");
    println!("cargo:rustc-link-arg-bins={}", resource.display());
    println!("cargo:rustc-link-arg-bins=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg-bins=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");

    let status = Command::new("node")
        .arg("tools/prepare.cjs")
        .arg(output)
        .status()
        .expect("Could not start Node.js to assemble the client scripts");
    assert!(status.success(), "Could not assemble the client scripts");
}

fn resource_compiler() -> PathBuf {
    let Some(program_files) = env::var_os("ProgramFiles(x86)") else {
        return "rc.exe".into();
    };
    let sdk = PathBuf::from(program_files).join("Windows Kits/10/bin");
    let architecture = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let versions = fs::read_dir(sdk).into_iter().flatten();
    versions
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let version = entry
                .file_name()
                .to_str()?
                .split('.')
                .map(str::parse::<u32>)
                .collect::<Result<Vec<_>, _>>()
                .ok()?;
            let path = entry.path().join(architecture).join("rc.exe");
            path.is_file().then_some((version, path))
        })
        .max_by(|a, b| a.0.cmp(&b.0))
        .map_or_else(|| "rc.exe".into(), |(_, path)| path)
}
