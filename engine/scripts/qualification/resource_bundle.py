import hashlib
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[3]
RESOURCES = ROOT / 'engine/resources'


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def resource_identity(root, index=None):
    value = hashlib.sha256()
    count = 0
    def visit(directory):
        nonlocal count
        for path in sorted(directory.iterdir(), key=lambda item: item.name):
            if path.is_symlink():
                raise RuntimeError(f'Resource symlink: {path}')
            if path.is_dir():
                visit(path)
            elif path.is_file():
                name = path.relative_to(root).as_posix()
                sha = digest(path)
                value.update(f'{name}\0{sha}\n'.encode())
                count += 1
                if index is not None:
                    index.append({'path': name, 'size': path.stat().st_size, 'sha256': sha})
            else:
                raise RuntimeError(f'Nonregular resource: {path}')
    visit(root)
    return value.hexdigest(), count


def stage_resources(tool, dest, reference=None):
    for name in ('profiles', 'nonplanar', 'info', 'printers', 'filament_mixing', 'fonts', 'handy_models', 'calib', 'cert', 'flush'):
        shutil.copytree(RESOURCES / name, dest / name)
    if reference and (reference / 'catalog').is_dir():
        shutil.copytree(reference / 'catalog', dest / 'catalog')
    else:
        subprocess.run([tool, '--flatten-catalog', dest / 'catalog', '--profiles', RESOURCES / 'profiles'], check=True)
    subprocess.run([sys.executable, ROOT / 'desktop/scripts/compact-profiles.py', dest], check=True, stdout=subprocess.DEVNULL)


def share_profile_assets(web, resources, index=None):
    shared = {item['path']: item for item in index if item['path'].startswith('profiles/')} if index is not None else {}
    duplicate_bytes = 0
    for asset in (web / 'profiles').rglob('*'):
        if not asset.is_file() or asset.suffix.lower() not in {'.png', '.stl'}:
            continue
        name = asset.relative_to(web).as_posix()
        original = resources / name
        expected = shared[name]['sha256'] if index is not None else digest(original)
        if digest(asset) != expected:
            raise RuntimeError(f'Profile asset has no identical shared resource: {asset}')
        duplicate_bytes += asset.stat().st_size
        if index is None:
            asset.unlink()
        else:
            shared[name]['shared'] = True
            original.unlink()
    print(f'Removed {duplicate_bytes} duplicated profile-asset bytes')


def stage_notices(web, prefix):
    shutil.copy2(ROOT / 'LICENSE', web / 'licence.txt')
    subprocess.run([sys.executable, ROOT / 'desktop/scripts/bundle-native-notices.py', '--root', ROOT, '--web', web, '--prefix', prefix], check=True)
