#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT

python3 - "$source_dir" "$test_root" <<'PY'
import os
import pathlib
import shutil
import subprocess
import sys

source, temp = map(pathlib.Path, sys.argv[1:])
script_src = source / 'run_onchange_after_sync-wallpapers.sh.tmpl'
catalog_src = source / '.chezmoidata/wallpapers.yaml'

assert script_src.is_file(), f'Missing {script_src}'
assert catalog_src.is_file(), f'Missing {catalog_src}'

empty_config = temp / 'empty.toml'
empty_config.write_text('')


def make_env(case_name):
    case_dir = temp / case_name
    fixture = case_dir / 'source'
    (fixture / '.chezmoidata').mkdir(parents=True)
    shutil.copy(script_src, fixture / script_src.name)

    home = case_dir / 'home'
    home.mkdir()
    state_home = case_dir / 'state'
    state_home.mkdir()
    fake_bin = case_dir / 'bin'
    fake_bin.mkdir()
    log_file = case_dir / 'curl.log'
    log_file.write_text('')
    lock_file = case_dir / 'curl.lock'

    def write_exec(path, body):
        path.write_text('#!/bin/bash\n' + body)
        path.chmod(0o755)

    write_exec(fake_bin / 'python3', 'echo "Runtime Python is forbidden" >&2\nexit 97\n')
    write_exec(
        fake_bin / 'curl',
        f'''set -euo pipefail
if ! mkdir "{lock_file}" 2>/dev/null; then
  echo "Concurrent curl detected" >&2
  exit 91
fi
trap 'rmdir "{lock_file}"' EXIT

out=""
ua=""
url=""
has_retry=0
while (($# > 0)); do
  case "$1" in
    -o|--output)
      out="$2"
      shift 2
      ;;
    -A|--user-agent)
      ua="$2"
      shift 2
      ;;
    --retry)
      has_retry=1
      shift 2
      ;;
    --retry-delay)
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done

printf '%s\\t%s\\t%s\\t%s\\n' "$url" "$ua" "$has_retry" "$out" >>"{log_file}"

if [[ "${{FAKE_CURL_FAIL_URL:-}}" == "$url" ]]; then
  printf 'partial-corrupt-data' >"$out"
  exit 22
fi

printf 'image-bytes:%s\\n' "$url" >"$out"
''',
    )

    return {
        'case_dir': case_dir,
        'fixture': fixture,
        'home': home,
        'state_home': state_home,
        'fake_bin': fake_bin,
        'log_file': log_file,
    }


def render_and_run(env_info, yaml_text, extra_env=None):
    (env_info['fixture'] / '.chezmoidata/wallpapers.yaml').write_text(yaml_text)
    rendered = subprocess.run(
        [
            'chezmoi',
            '--config', str(empty_config),
            '--source', str(env_info['fixture']),
            'execute-template',
            '-f', str(env_info['fixture'] / script_src.name),
        ],
        text=True,
        capture_output=True,
    )
    assert rendered.returncode == 0, rendered.stderr
    rendered_script = env_info['case_dir'] / 'sync-wallpapers.sh'
    rendered_script.write_text(rendered.stdout)

    run_env = {
        **os.environ,
        'HOME': str(env_info['home']),
        'XDG_STATE_HOME': str(env_info['state_home']),
        'PATH': f"{env_info['fake_bin']}:/usr/bin:/bin",
        'WALLPAPER_DOWNLOAD_DELAY': '0',
    }
    if extra_env:
        run_env.update(extra_env)

    result = subprocess.run(
        ['/bin/bash', str(rendered_script)],
        text=True,
        capture_output=True,
        env=run_env,
    )
    return rendered.stdout, result


def read_calls(env_info):
    lines = [line for line in env_info['log_file'].read_text().splitlines() if line]
    return [line.split('\t') for line in lines]


# 1. Sequential download with User-Agent + retry, and idempotent skip on rerun
env = make_env('sequential_and_idempotent')
catalog = '''wallpapers:
  Monet/first.jpg: https://example.test/first.jpg
  Monet/second.jpg: https://example.test/second.jpg
'''
rendered_1, res = render_and_run(env, catalog)
assert res.returncode == 0, res.stderr

calls = read_calls(env)
assert len(calls) == 2, calls
assert [c[0] for c in calls] == [
    'https://example.test/first.jpg',
    'https://example.test/second.jpg',
], calls
assert all(c[1] and 'chezmoi' in c[1].lower() for c in calls), f'Expected custom User-Agent: {calls}'
assert all(c[2] == '1' for c in calls), f'Expected --retry flag: {calls}'

wp_dir = env['home'] / 'Pictures/Wallpapers'
assert (wp_dir / 'Monet/first.jpg').read_text() == 'image-bytes:https://example.test/first.jpg\n'
assert (wp_dir / 'Monet/second.jpg').read_text() == 'image-bytes:https://example.test/second.jpg\n'
assert not any(p.name.startswith('.') for p in wp_dir.rglob('*')), 'No dotfiles inside Wallpapers dir'

# Re-running with the same catalog makes zero new downloads
env['log_file'].write_text('')
_, res = render_and_run(env, catalog)
assert res.returncode == 0, res.stderr
assert read_calls(env) == [], f'Expected skip on rerun, got {read_calls(env)}'
print('PASS test_sync_downloads_declared_wallpapers_sequentially_with_user_agent_and_skips_existing')


# 2. Updating a URL changes rendered script and re-downloads only the changed file
updated_catalog = '''wallpapers:
  Monet/first.jpg: https://example.test/first-v2.jpg
  Monet/second.jpg: https://example.test/second.jpg
'''
env['log_file'].write_text('')
rendered_2, res = render_and_run(env, updated_catalog)
assert res.returncode == 0, res.stderr
assert rendered_2 != rendered_1, 'URL change must alter rendered script so run_onchange_ triggers'
calls = read_calls(env)
assert [c[0] for c in calls] == ['https://example.test/first-v2.jpg'], calls
assert (wp_dir / 'Monet/first.jpg').read_text() == 'image-bytes:https://example.test/first-v2.jpg\n'
print('PASS test_sync_redownloads_wallpaper_when_declared_url_changes')


# 3. Dropping a managed wallpaper removes it and empty subdirs while preserving unmanaged files
env = make_env('prune_and_preserve')
wp_dir = env['home'] / 'Pictures/Wallpapers'
initial = '''wallpapers:
  Monet/keep.jpg: https://example.test/keep.jpg
  Monet/drop.jpg: https://example.test/drop.jpg
  TempArtist/only.jpg: https://example.test/only.jpg
'''
_, res = render_and_run(env, initial)
assert res.returncode == 0, res.stderr

(wp_dir / 'personal.jpg').write_text('my-photo')
(wp_dir / 'Monet/custom.jpg').write_text('my-monet')

reduced = '''wallpapers:
  Monet/keep.jpg: https://example.test/keep.jpg
'''
_, res = render_and_run(env, reduced)
assert res.returncode == 0, res.stderr
assert (wp_dir / 'Monet/keep.jpg').is_file()
assert not (wp_dir / 'Monet/drop.jpg').exists()
assert not (wp_dir / 'TempArtist').exists(), 'Empty managed subdir should be pruned'
assert (wp_dir / 'personal.jpg').read_text() == 'my-photo'
assert (wp_dir / 'Monet/custom.jpg').read_text() == 'my-monet'
print('PASS test_sync_removes_dropped_managed_wallpaper_and_preserves_unmanaged_files')


# 4. Failed download leaves no partial destination or leftover temp files, and retry skips already-downloaded files
env = make_env('failed_download_is_atomic')
wp_dir = env['home'] / 'Pictures/Wallpapers'
fail_catalog = '''wallpapers:
  Monet/a-good.jpg: https://example.test/good.jpg
  Monet/z-broken.jpg: https://example.test/broken.jpg
'''
_, res = render_and_run(
    env, fail_catalog, extra_env={'FAKE_CURL_FAIL_URL': 'https://example.test/broken.jpg'}
)
assert res.returncode != 0, 'Script must fail when curl fails'
assert (wp_dir / 'Monet/a-good.jpg').is_file()
assert not (wp_dir / 'Monet/z-broken.jpg').exists(), 'Failed download must not leave destination file'
leftover_tmps = list(wp_dir.rglob('*.tmp*'))
assert leftover_tmps == [], f'Leftover temp files: {leftover_tmps}'

env['log_file'].write_text('')
_, res = render_and_run(env, fail_catalog)
assert res.returncode == 0, res.stderr
assert [c[0] for c in read_calls(env)] == ['https://example.test/broken.jpg']
assert (wp_dir / 'Monet/z-broken.jpg').is_file()
print('PASS test_sync_does_not_leave_partial_file_or_temp_files_when_download_fails')


# 5. Unsafe relative paths are rejected
for bad_path in ('../escape.jpg', '/abs/escape.jpg', 'Monet/../../escape.jpg'):
    env = make_env('unsafe_' + bad_path.replace('/', '_').replace('.', 'd'))
    _, res = render_and_run(env, f'wallpapers:\n  "{bad_path}": https://example.test/x.jpg\n')
    assert res.returncode != 0, f'Expected rejection for {bad_path}'
print('PASS test_sync_rejects_unsafe_relative_paths')


# 6. Production catalog renders all 9 Monet wallpapers and passes bash -n
prod_rendered = subprocess.run(
    [
        'chezmoi',
        '--config', str(empty_config),
        '--source', str(source),
        'execute-template',
        '-f', str(script_src),
    ],
    text=True,
    capture_output=True,
)
assert prod_rendered.returncode == 0, prod_rendered.stderr
syntax = subprocess.run(['/bin/bash', '-n'], input=prod_rendered.stdout, text=True, capture_output=True)
assert syntax.returncode == 0, syntax.stderr

expected_files = [
    'Monet/bassin-d-argenteuil.jpg',
    'Monet/bodmer-oak-fontainebleau.jpg',
    'Monet/grainstacks-in-bright-sunlight-1890.jpg',
    'Monet/haystacks-end-of-summer.jpg',
    'Monet/la-corniche-near-monaco.jpg',
    'Monet/le-parc-monceau.jpg',
    'Monet/the-japanese-footbridge-1899.jpg',
    'Monet/water-lilies-setting-sun.jpg',
    'Monet/waterlilies.jpg',
]
for rel in expected_files:
    assert rel in prod_rendered.stdout, f'Missing {rel} in rendered script'
assert prod_rendered.stdout.count('https://upload.wikimedia.org/') == 9
print('PASS test_production_catalog_renders_all_nine_monet_wallpapers')
PY
