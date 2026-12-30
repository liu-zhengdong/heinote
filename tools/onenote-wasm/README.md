# `tools/onenote-wasm`

Thin `wasm32-unknown-unknown` adapter over [`onenote_parser`](https://github.com/msiemens/onenote.rs) (`>= 2.1.1`, MPL-2.0) and [`cab`](https://github.com/mdsteele/rust-cab) for HeiNote's `ITEM-88` native OneNote importer.

Prebuilt output lives at `backend/internal/ioops/onenote-parser.wasm` (embedded into the Go backend binary via `//go:embed`) so runtime/CI/desktop builds require zero Rust toolchain.

## Rebuild `.wasm`

```bash
export PATH="$HOME/.cargo/bin:$(brew --prefix rustup 2>/dev/null)/bin:$PATH"
cargo build --manifest-path tools/onenote-wasm/Cargo.toml --target wasm32-unknown-unknown --release
cp tools/onenote-wasm/target/wasm32-unknown-unknown/release/onenote_wasm.wasm backend/internal/ioops/onenote-parser.wasm
```
