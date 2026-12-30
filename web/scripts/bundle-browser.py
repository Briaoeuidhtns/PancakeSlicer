import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
WEB = ROOT / 'web'
sys.path.insert(0, str(ROOT / 'engine/scripts/qualification'))
from resource_bundle import digest, resource_identity, share_profile_assets, stage_notices, stage_resources


def resources(runtime, native):
    dest = runtime / 'resources'
    reference = os.getenv('ORCA_ENGINE_REFERENCE')
    stage_resources(native, dest, Path(reference) if reference else None)
    browser = dest / 'browser'
    browser.mkdir()
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run([native, '--dump-options', browser / 'options.json', '--profiles', dest / 'profiles', '--datadir', tmp], check=True)
    return dest


def application(runtime, manifest, revision):
    goroot = Path(subprocess.check_output(['go', 'env', 'GOROOT'], cwd=ROOT / 'server', text=True).strip())
    shutil.copyfile(goroot / 'lib/wasm/wasm_exec.js', runtime / 'wasm_exec.js')
    encoded = base64.b64encode(manifest).decode()
    subprocess.run(['go', 'build', '-trimpath', '-mod=vendor', '-ldflags',
                    f'-s -w -X main.browserManifest={encoded} -X main.browserIndexSHA256={digest(runtime / "resources.json")} -X main.buildRevision={revision} -X main.buildImage=pancakeslicer-browser',
                    '-o', runtime / 'application.wasm', '.'], cwd=ROOT / 'server', check=True,
                   env={**os.environ, 'GOOS': 'js', 'GOARCH': 'wasm', 'CGO_ENABLED': '0'})


def main():
    native = os.getenv('ORCA_NATIVE_TOOL') or shutil.which('nonplanar_slice_tool')
    if not native:
        raise SystemExit('Set ORCA_NATIVE_TOOL to the matching native nonplanar_slice_tool for catalog generation.')
    build = ROOT / 'build-browser'
    wasm = Path(os.getenv('ORCA_WASM_ENGINE_DIR', build / 'engine/tests/fff_print')).resolve()
    module = wasm / 'nonplanar_slice_tool.mjs'
    binary = module.with_suffix('.wasm')
    if not module.is_file() or not binary.is_file():
        raise SystemExit(f'Missing Emscripten engine in {wasm}. Run scripts/browser-engine.sh or set ORCA_WASM_ENGINE_DIR.')
    revision = os.getenv('ORCA_BUILD_REVISION') or (subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip() if (ROOT / '.git').exists() else 'unknown')
    out = WEB / 'dist-browser'
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        runtime = Path(tmp) / 'runtime'
        runtime.mkdir()
        for path in sorted(wasm.iterdir()):
            if path.is_file() and path.suffix in ('.wasm', '.js', '.mjs', '.data'):
                shutil.copyfile(path, runtime / path.name)
        dest = resources(runtime, native)
        (runtime / binary.name).rename(dest / binary.name)
        index = []
        resource_hash, _ = resource_identity(dest, index)
        share_profile_assets(out, dest, index)
        sha = next(item['sha256'] for item in index if item['path'] == binary.name)
        config = {}
        identity = {'schema': 3, 'available': True, 'backend': 'emscripten', 'platform': {'os': 'js', 'arch': 'wasm'},
                    'source_sha': revision, 'binary_sha256': sha, 'resources_sha256': resource_hash}
        manifest = json.dumps(identity, separators=(',', ':')).encode()
        if os.getenv('ORCA_WEB_SURFACE_MANIFEST'):
            manifest = Path(os.environ['ORCA_WEB_SURFACE_MANIFEST']).read_bytes()
            supplied = json.loads(manifest)
            if any(supplied.get(k) != v for k, v in identity.items()):
                raise SystemExit('Qualification manifest does not match this WASM engine and resource set')
            proof = Path(os.environ['ORCA_WEB_ARTIFACT_QUALIFICATION'])
            shutil.copyfile(proof, dest / 'browser/qualification.json')
            index.append({'path': 'browser/qualification.json', 'size': proof.stat().st_size, 'sha256': digest(proof)})
            config['ORCA_WEB_ARTIFACT_QUALIFICATION'] = '/resources/browser/qualification.json'
        if os.getenv('ORCA_WEB_SOURCE_ARCHIVE'):
            shutil.copyfile(os.environ['ORCA_WEB_SOURCE_ARCHIVE'], runtime / 'source.tar.gz')
            config['ORCA_BUILD_SOURCE_SHA256'] = digest(runtime / 'source.tar.gz')
        elif os.getenv('ORCA_WEB_SOURCE_URL'):
            config['ORCA_WEB_SOURCE_URL'] = os.environ['ORCA_WEB_SOURCE_URL']
        (runtime / 'resources.json').write_text(json.dumps(index, separators=(',', ':')))
        (runtime / 'config.json').write_text(json.dumps(config))
        (runtime / 'surface-manifest.json').write_bytes(manifest)
        application(runtime, manifest, revision)
        subprocess.run([sys.executable, ROOT / 'server/support-fins/build.py', '--browser', runtime], check=True)
        runtime.rename(out / 'runtime')
    shutil.copyfile(WEB / 'browser-runtime-sw.js', out / 'browser-runtime-sw.js')
    (out / '_headers').write_text('/*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n')
    prefix = os.getenv('ORCA_WASM_DEPENDENCY_PREFIX', build / 'deps/OrcaSlicer_dep/usr/local')
    stage_notices(out, prefix)


if __name__ == '__main__':
    main()
