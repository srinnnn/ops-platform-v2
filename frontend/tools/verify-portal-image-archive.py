"""Verify an archived Portal image without importing it or contacting ACR."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile

SOURCE_REPO = "https://git.baozun.com/rsc-1zu/ops-portal"
ARCHIVE = "image-verified.tar.gz"
ACR_REPO = "alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal"


def verify(directory, revision, image_id):
    if not re.fullmatch(r"[a-f0-9]{40}", revision) or not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id):
        raise ValueError("invalid expected revision or image ID")
    checksum = (directory / "image-verified.sha256").read_text(encoding="ascii").strip()
    match = re.fullmatch(r"([a-f0-9]{64}) [ *]" + re.escape(ARCHIVE), checksum)
    if not match:
        raise ValueError("invalid archived checksum record")
    image_result = dict(line.split("=", 1) for line in (directory / "image-result.txt").read_text(encoding="ascii").splitlines())
    if image_result != {"source_commit": revision, "local_image_id": image_id,
                        "profile": "base-platform", "registry_publication": "NOT_RUN"}:
        raise ValueError("build result differs from the verified candidate")
    digest = hashlib.sha256()
    with (directory / ARCHIVE).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
        if digest.hexdigest() != match.group(1):
            raise ValueError("archive checksum mismatch")
        source.seek(0)
        with tarfile.open(fileobj=source, mode="r:gz") as archived:
            def small_member(name):
                path = PurePosixPath(name)
                if path.is_absolute() or ".." in path.parts:
                    raise ValueError("invalid archive member")
                matches = [m for m in archived.getmembers() if m.name == name]
                if len(matches) != 1 or not matches[0].isfile() or matches[0].size > 1024 * 1024:
                    raise ValueError("missing, ambiguous or oversized metadata: " + name)
                with archived.extractfile(matches[0]) as member:
                    return member.read()
            manifest = json.loads(small_member("manifest.json"))
            if len(manifest) != 1 or manifest[0].get("RepoTags"):
                raise ValueError("expected one image saved by ID without a tag")
            raw_config = small_member(manifest[0]["Config"])
            config_digest = "sha256:" + hashlib.sha256(raw_config).hexdigest()
            if "index.json" in archived.getnames():
                descriptors = json.loads(small_member("index.json"))["manifests"]
                if len(descriptors) != 1 or descriptors[0].get("annotations", {}).get("org.opencontainers.image.ref.name"):
                    raise ValueError("expected a single untagged OCI descriptor")
                def read_descriptor(descriptor):
                    digest = descriptor["digest"]
                    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
                        raise ValueError("invalid OCI manifest digest")
                    raw = small_member("blobs/sha256/" + digest.split(":")[1])
                    if "sha256:" + hashlib.sha256(raw).hexdigest() != digest:
                        raise ValueError("OCI descriptor digest mismatch")
                    return json.loads(raw)
                manifest_digest = descriptors[0]["digest"]
                oci_manifest = read_descriptor(descriptors[0])
                if "manifests" in oci_manifest:
                    runtime = []
                    for entry in oci_manifest["manifests"]:
                        if entry.get("annotations", {}).get("vnd.docker.reference.type") == "attestation-manifest":
                            continue
                        runtime.append(entry)
                    if len(runtime) != 1 or runtime[0].get("platform") != {"architecture": "amd64", "os": "linux"}:
                        raise ValueError("expected one Linux amd64 runtime manifest")
                    oci_manifest = read_descriptor(runtime[0])
                if oci_manifest["config"]["digest"] != config_digest:
                    raise ValueError("OCI manifest does not reference the verified config")
            else:
                manifest_digest = config_digest
            if image_id not in (manifest_digest, config_digest):
                raise ValueError("archived image ID mismatch")
            config = json.loads(raw_config)
            labels = config.get("config", {}).get("Labels", {})
            if (labels.get("org.opencontainers.image.revision") != revision
                    or labels.get("org.opencontainers.image.source") != SOURCE_REPO
                    or (config.get("os"), config.get("architecture")) != ("linux", "amd64")):
                raise ValueError("archived source or platform mismatch")
    return {"archive_sha256": digest.hexdigest(), "image_id": image_id, "revision": revision,
            "platform": "linux/amd64", "registry_checked": False}


def check_target(revision, image_id):
    target = "{}:{}".format(ACR_REPO, revision[:7])
    result = subprocess.run(
        ["docker", "pull", target], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        universal_newlines=True, timeout=90,
    )
    if result.returncode:
        expected_prefix = "Error response from daemon: manifest for {} not found: ".format(target)
        lines = result.stdout.strip().splitlines()
        allowed = ("manifest unknown", "manifest unknown: manifest unknown")
        if not lines or lines[-1] not in tuple(expected_prefix + detail for detail in allowed):
            raise ValueError("could not verify registry tag state")
        return {"target": target, "state": "absent"}
    actual = subprocess.check_output(
        ["docker", "image", "inspect", "--format", "{{.Id}}", target],
        universal_newlines=True, stderr=subprocess.DEVNULL, timeout=15,
    ).strip()
    if actual != image_id:
        raise ValueError("registry target already exists with a different image")
    return {"target": target, "state": "same_image"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--image-id", required=True)
    parser.add_argument("--check-target", action="store_true", help="read the company ACR tag without pushing")
    args = parser.parse_args()
    try:
        result = verify(args.directory, args.revision, args.image_id)
        if args.check_target:
            result["registry_checked"] = True
            result["registry"] = check_target(args.revision, args.image_id)
        print(json.dumps(result, indent=2))
    except (OSError, ValueError, tarfile.TarError, KeyError, TypeError, subprocess.SubprocessError) as error:
        parser.exit(1, "Portal archive verification failed: {}\n".format(error))
