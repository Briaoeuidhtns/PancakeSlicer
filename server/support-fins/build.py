import argparse
import hashlib
from pathlib import Path
import runpy
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

REVISION = '529d28b4cd35fc32a236bd4a4af9963ce47b4ecf'
SHA256 = '924aa367b3225a68a6cea11e95e0c6213b172992bb0ef64eedc66fa4048749a7'
URL = f'https://github.com/gittrahan/support-fins/archive/{REVISION}.tar.gz'


def unpack(directory):
    archive = directory / 'source.tar.gz'
    with urllib.request.urlopen(URL, timeout=60) as response, archive.open('wb') as output:
        shutil.copyfileobj(response, output)
    with archive.open('rb') as source:
        if hashlib.file_digest(source, 'sha256').hexdigest() != SHA256:
            raise SystemExit('Support Fins source checksum mismatch')
    with tarfile.open(archive) as tar:
        tar.extractall(directory, filter='data')
    return directory / f'support-fins-{REVISION}'


def bundle(source, output, entry, *flags):
    esbuild = shutil.which('esbuild', path=str(Path(__file__).resolve().parents[2] / 'web/node_modules/.bin'))
    if not esbuild:
        raise SystemExit('Run npm ci --prefix web to install esbuild')
    subprocess.run([esbuild, entry, '--bundle',
                    *flags, f'--outfile={output / "support-fins.mjs"}'], cwd=source, check=True)


def build_cli(source, output):
    cli = source / 'plugins/cli'
    upstream = runpy.run_path(str(cli / 'build.py'))
    entry = upstream['_entry'](cli / 'support-fins.js', cli / 'build')
    bundle(source, output, entry, *upstream['ESBUILD_ARGS'], f'--define:SUPPORT_FINS_VERSION="{REVISION}"')
    shutil.copyfile(source / 'web/vendor/manifold-3d-3.5.4/license.manifold.txt', output / 'MANIFOLD-LICENSE')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    parser.add_argument('--browser', action='store_true')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        source = unpack(Path(tmp))
        output = args.output.resolve()
        output.mkdir(parents=True, exist_ok=True)
        if args.browser:
            bundle(source, output, Path(__file__).with_name('browser.js').resolve(),
                   '--alias:support-fins=.', '--format=esm', '--platform=browser', '--target=es2022')
        else:
            build_cli(source, output)
        shutil.copyfile(source / 'LICENSE', output / 'LICENSE')


if __name__ == '__main__':
    main()
