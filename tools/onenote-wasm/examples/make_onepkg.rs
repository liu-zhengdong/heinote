use cab::{CabinetBuilder, CompressionType};
use std::env;
use std::fs::{self, File};
use std::io;
use std::path::Path;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.len() < 2 {
        eprintln!("Usage: make_onepkg <output.onepkg> <archive_name=local_path> [...]");
        std::process::exit(2);
    }

    let output_path = &args[0];
    let mut pairs: Vec<(String, String)> = Vec::new();
    for spec in &args[1..] {
        let Some((arc_name, local_path)) = spec.split_once('=') else {
            return Err(format!("Expected <archive_name=local_path>, got: {spec}").into());
        };
        if !Path::new(local_path).is_file() {
            return Err(format!("Input file does not exist: {local_path}").into());
        }
        pairs.push((arc_name.to_string(), local_path.to_string()));
    }

    let mut builder = CabinetBuilder::new();
    {
        let folder = builder.add_folder(CompressionType::MsZip);
        for (arc_name, _) in &pairs {
            folder.add_file(arc_name.clone());
        }
    }

    if let Some(parent) = Path::new(output_path).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let out_file = File::create(output_path)?;
    let mut writer = builder.build(out_file)?;
    while let Some(mut entry_writer) = writer.next_file()? {
        let arc_name = entry_writer.file_name().to_string();
        let (_, local_path) = pairs
            .iter()
            .find(|(name, _)| name == &arc_name)
            .ok_or_else(|| format!("Unexpected cabinet entry order: {arc_name}"))?;
        let mut src = File::open(local_path)?;
        io::copy(&mut src, &mut entry_writer)?;
    }
    writer.finish()?;
    Ok(())
}
