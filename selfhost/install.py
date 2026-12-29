"""Self-host image selection and upgrades. Invoked by riff on Ubuntu."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
RIFF = ROOT / "selfhost/riff"
PIN = Path("/etc/riff-image")
REQUEST = Path("/etc/riff-install-request")
ENV = Path("/etc/riff/riff.env")
REPOSITORY = "ghcr.io/mtata55/riff-server"
VERSION = r"(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}"
DIGEST = r"sha256:[0-9a-f]{64}"


def check(condition, message):
    if not condition:
        raise ValueError(message)


def unique(pairs):
    obj = dict(pairs)
    check(len(obj) == len(pairs), "Duplicate release field.")
    return obj


def release(text):
    record = json.loads(text, object_pairs_hook=unique)
    if isinstance(record, dict) and set(record) == {"released"} and record["released"] is False:
        return None
    fields = {"version": VERSION, "commit": r"[0-9a-f]{40}", "digest": DIGEST}
    check(isinstance(record, dict) and record.keys() == fields.keys() and
          all(isinstance(record[k], str) and re.fullmatch(pattern, record[k])
              for k, pattern in fields.items()), "Invalid self-host release file.")
    return record


def run(*args, **options):
    return subprocess.run(args, cwd=ROOT, check=True, text=True, **options)


def git(*args):
    return run("git", *args, stdout=subprocess.PIPE).stdout.strip()


def checkout(commit):
    # Only Git's child process gets a public umask. Pins and backups stay private.
    run("git", "checkout", "-q", "--detach", commit, umask=0o022)


def repair():
    # Checkout leaves unchanged files alone, including old 0600 build inputs.
    paths = run("git", "ls-files", "-z", "--", "package*.json", "tsconfig.json",
                "src", "public", stdout=subprocess.PIPE).stdout
    directories = set()
    for name in paths.split("\0"):
        if not name:
            continue
        path = ROOT / name
        if path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1:
            continue
        mode = path.stat().st_mode
        if mode & 0o044 != 0o044:
            path.chmod(mode | 0o044)
        for parent in path.parents:
            if parent == ROOT:
                break
            directories.add(parent)
    for parent in directories:
        mode = parent.stat().st_mode
        if mode & 0o055 != 0o055:
            parent.chmod(mode | 0o055)


def version(commit):
    value = json.loads(git("show", commit + ":package.json"))["version"]
    check(isinstance(value, str) and re.fullmatch(VERSION, value), "Invalid package version.")
    return value


def validate_target(record, ref):
    commit = record["commit"]
    check(git("rev-parse", "--verify", commit + "^{commit}") == commit, "Invalid release commit.")
    git("merge-base", "--is-ancestor", commit, ref)
    check(version(commit) == record["version"], "Release version and checkout disagree.")
    return REPOSITORY + "@" + record["digest"]


def installed():
    if not PIN.exists():
        return None
    image = PIN.read_text().removesuffix("\n")
    check(re.fullmatch(re.escape(REPOSITORY + "@") + DIGEST, image), "Invalid installed image pin.")
    return image


def atomic(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as stream:
        stream.write(value + "\n")
    os.replace(stream.name, path)


def set_image(image):
    if image:
        atomic(PIN, image)
    else:
        PIN.unlink(missing_ok=True)


def verify(image, commit, expected_version):
    result = run("docker", "image", "inspect", image, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    data = json.loads(result.stdout)[0]
    check(image in (data.get("RepoDigests") or []), "Image digest mismatch. Stopping without fallback.")
    labels = data["Config"].get("Labels") or {}
    check(labels.get("org.opencontainers.image.revision") == commit and
          labels.get("org.opencontainers.image.version") == expected_version,
          "Image and installer version or commit mismatch. Stopping without fallback.")


def ensure_installed(image, commit):
    current = version(commit)
    try:
        verify(image, commit, current)
    except subprocess.CalledProcessError as exc:
        if not re.search(r"no such (?:image|object)|not found", exc.stderr or "", re.I):
            raise ValueError(f"Cannot inspect installed image: {exc.stderr or exc}") from exc
        print("The pinned image is missing locally. Restoring the same digest.")
        pull(dict(version=current, commit=commit, digest=image.split("@")[1]), "HEAD", allow_source=False)


def pull(record, ref, allow_source):
    image = validate_target(record, ref)
    print(f"Downloading the prebuilt Riff {record['version']} image from GitHub. This can take a minute.", flush=True)
    try:
        result = run("docker", "pull", image, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except subprocess.CalledProcessError as exc:
        # Docker reports content verification failures as command errors too.
        integrity = (r"mismatch|verification failed|failed to verify|does not match|did not match|"
                     r"invalid (?:checksum|digest)|unexpected (?:digest|commit)|failed size validation|"
                     r"checksum failed|wrong digest|content digest|digest verification")
        reported = re.findall(r"^Digest:\s*(\S+)", exc.stdout or "", re.M)
        if re.search(integrity, exc.stdout or "", re.I) or any(d != record["digest"] for d in reported):
            raise ValueError("Docker rejected the image digest or content. Stopping without fallback.") from exc
        check(allow_source, "Cannot pull the pinned image. The current installation is unchanged.")
        print("Could not pull the prebuilt image. Building the same commit from source instead.")
        return None
    for actual in re.findall(r"^Digest:\s*(\S+)", result.stdout, re.M):
        check(actual == record["digest"], "Pull digest mismatch. Stopping without fallback.")
    verify(image, record["commit"], record["version"])
    return image


def choose(record):
    if not record:
        print("Building Riff from source on this server. This takes a few minutes.")
        return "source"
    print("Prebuilt (faster) downloads the image GitHub built from this public code.")
    print("Build from source compiles Riff on your server and takes a few minutes longer.")
    while True:
        answer = input("How to install Riff? [prebuilt] or source: ").strip().lower() or "prebuilt"
        if answer in ("source", "prebuilt"):
            return answer
        print("Enter prebuilt or source.")


def clean():
    check(not git("status", "--porcelain"), "The checkout contains local changes. Resolve them first.")


def prepare():
    # Preserve existing installs, including source installs without a pin.
    pin = installed()
    if pin:
        commit = git("rev-parse", "HEAD")
        ensure_installed(pin, commit)
        return
    if ENV.exists():
        return
    if REQUEST.exists():
        text = REQUEST.read_text().strip()
        if text == "source":
            return
        record = release(text)
        check(record, "Missing requested image.")
    else:
        record = release((ROOT / "selfhost/release.json").read_text())
        if choose(record) == "source":
            atomic(REQUEST, "source")
            return
    clean()
    # Persist the requested pair before moving off the manifest commit.
    atomic(REQUEST, json.dumps(record))
    image = pull(record, "HEAD", allow_source=True)
    checkout(record["commit"])
    if image:
        set_image(image)
    else:
        atomic(REQUEST, "source")


def describe():
    image = installed()
    commit = git("rev-parse", "HEAD")
    current = version(commit)
    print(f"Install: {'prebuilt' if image else 'source'}  version {current}  commit {commit}")
    if image:
        try:
            verify(image, commit, current)
        except subprocess.CalledProcessError as exc:
            raise ValueError("Cannot inspect pinned image. Run sudo riff setup to check and restore it. "
                             f"{exc.stderr or exc}") from exc


def start(image):
    reference = image or "riff-server:local"
    env = {**os.environ, "RIFF_IMAGE": reference}
    compose = ("docker", "compose", "--env-file", ENV, "-f", ROOT / "selfhost/compose.yaml")
    try:
        run(*compose, "up", "-d", "--no-build" if image else "--build", "--wait", env=env)
    except subprocess.CalledProcessError:
        try:
            run(*compose, "logs", "--tail", "20", "riff", env=env, stdout=sys.stderr)
        except (OSError, subprocess.CalledProcessError):
            print("Could not read Riff logs.", file=sys.stderr)
        raise
    container = run(*compose, "ps", "-q", "riff", env=env, stdout=subprocess.PIPE).stdout.strip()
    check(container, "No running Riff container found.")
    expected = run("docker", "image", "inspect", "--format", "{{.Id}}", reference,
                   stdout=subprocess.PIPE).stdout.strip()
    actual = run("docker", "inspect", "--format", "{{.Image}}", container,
                 stdout=subprocess.PIPE).stdout.strip()
    check(expected and actual == expected, "Running container does not match the expected Riff image.")


def change(mode):
    previous = git("rev-parse", "HEAD")
    old = installed()
    if mode == "update":
        check(old, "Expected a pinned installation.")
    elif mode not in ("source", "prebuilt"):
        raise ValueError("Use sudo riff switch source or sudo riff switch prebuilt.")
    if old:
        ensure_installed(old, previous)
    if mode != "update" and bool(old) == (mode == "prebuilt"):
        print("Already using " + mode + ".")
        return
    clean()
    target, image = previous, None
    if mode != "source":
        git("fetch", "-q", "origin", "main:refs/remotes/origin/main")
        # The checked-out build predates its own digest. Always consult the
        # fetched branch, without checking out the manifest commit.
        record = release(git("show", "origin/main:selfhost/release.json"))
        if not record:
            check(old, "No prebuilt release yet. Keeping source mode.")
            print("No newer release.")
            return
        target = record["commit"]
        validate_target(record, "origin/main")
        current = tuple(map(int, version(previous).split(".")))
        candidate = tuple(map(int, record["version"].split(".")))
        if not old:
            check(candidate >= current, "The available image is older than this source version. Keeping source mode.")
        else:
            if candidate == current:
                check(target == previous and old == REPOSITORY + "@" + record["digest"],
                      "Release changed without a version increase. Stopping.")
            if candidate <= current:
                print("No newer release.")
                return
            git("merge-base", "--is-ancestor", previous, target)
    backup = run(RIFF, "backup", stdout=subprocess.PIPE).stdout.strip()
    print(backup, flush=True)
    if mode != "source":
        image = pull(record, "origin/main", allow_source=False)
    repair()
    try:
        checkout(target)
        set_image(image)
        start(image)
    except (Exception, KeyboardInterrupt) as exc:
        if isinstance(exc, ValueError):
            print(exc, file=sys.stderr)
        print(f"Change failed. Restoring the previous checkout and image at {previous}.", file=sys.stderr)
        try:
            checkout(previous)
            set_image(old)
            start(old)
        except (Exception, KeyboardInterrupt) as rollback:
            raise ValueError(f"Rollback failed. Riff is down. Fix the error and retry with sudo riff setup. "
                             f"{backup}") from rollback
        raise ValueError("Change failed. The previous installation is running again.") from exc

    # Host and provider checks can fail independently of the new installation.
    action = "update" if mode == "update" else f"switch to {mode}"
    print(f"Riff {action} succeeded. Running riff doctor.", flush=True)
    try:
        run(RIFF, "doctor")
    except (subprocess.CalledProcessError, OSError) as exc:
        if isinstance(exc, OSError):
            print(f"Could not run riff doctor: {exc}", file=sys.stderr)
        print(f"Riff {action} succeeded and remains in place. "
              "Address the FAIL items or errors above, then run sudo riff doctor again.", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    try:
        action, *args = sys.argv[1:]
        if action == "prepare":
            prepare()
        elif action == "repair":
            repair()
        elif action == "describe":
            describe()
        elif action == "change":
            change(*args)
        else:
            raise ValueError("Invalid install action.")
    except (ValueError, OSError, subprocess.CalledProcessError, EOFError, KeyError, IndexError) as error:
        sys.exit("Riff installation stopped: " + str(error))
