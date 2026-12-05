#!/usr/bin/env python3
"""Create or update everything behind POST /telemetry. Safe to run again.

  AWS_PROFILE=... CF_DISTRIBUTION_ID=... deploy/setup-telemetry.py            # show the plan only
  AWS_PROFILE=... CF_DISTRIBUTION_ID=... deploy/setup-telemetry.py --apply

- private S3 bucket (all public access blocked, history objects expire after 90 days)
- IAM role for the function: write to that bucket, read the <boardid>/enabled markers, logs
- Lambda@Edge function device-telemetry (us-east-1): publishes a new version when the code changed
- CloudFront behavior /telemetry: HTTPS only, not cached, body passed to the function. The /metar*
  behavior is not touched.

Enable a board afterwards:  aws s3api put-object --bucket tedder-device-telemetry --key <boardid>/enabled
"""
import base64
import copy
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import zipfile

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
BUCKET = "tedder-device-telemetry"      # same as telemetry.js
BUCKET_REGION = "us-west-2"
FN = "device-telemetry"
FN_REGION = "us-east-1"                 # Lambda@Edge
ROLE = "device-telemetry-edge"
PATH = "/telemetry"
CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"   # AWS managed cache policy
APPLY = "--apply" in sys.argv[1:]


def aws(*args, check=True):
    r = subprocess.run(["aws", *args, "--output", "json"], capture_output=True, text=True)
    if r.returncode:
        if check:
            sys.exit(f"aws {' '.join(args[:3])} failed: {r.stderr.strip()}")
        return None
    return json.loads(r.stdout) if r.stdout.strip() else {}


def step(text):
    print(("do:   " if APPLY else "plan: ") + text)
    return APPLY


def bucket():
    if aws("s3api", "head-bucket", "--bucket", BUCKET, check=False) is None:
        if step(f"create bucket {BUCKET} in {BUCKET_REGION}"):
            aws("s3api", "create-bucket", "--bucket", BUCKET, "--region", BUCKET_REGION,
                "--create-bucket-configuration", f"LocationConstraint={BUCKET_REGION}")
    if step("block all public access; expire objects tagged retention=history after 90 days"):
        aws("s3api", "put-public-access-block", "--bucket", BUCKET, "--public-access-block-configuration",
            "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true")
        aws("s3api", "put-bucket-lifecycle-configuration", "--bucket", BUCKET, "--lifecycle-configuration",
            json.dumps({"Rules": [{"ID": "expire-history", "Status": "Enabled",
                                   "Filter": {"Tag": {"Key": "retention", "Value": "history"}},
                                   "Expiration": {"Days": 90}}]}))


def role():
    trust = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": "sts:AssumeRole",
             "Principal": {"Service": ["lambda.amazonaws.com", "edgelambda.amazonaws.com"]}}]}
    policy = {"Version": "2012-10-17", "Statement": [
        {"Effect": "Allow", "Action": ["s3:PutObject", "s3:PutObjectTagging"],
         "Resource": f"arn:aws:s3:::{BUCKET}/*"},
        {"Effect": "Allow", "Action": "s3:GetObject", "Resource": f"arn:aws:s3:::{BUCKET}/*/enabled"}]}
    got = aws("iam", "get-role", "--role-name", ROLE, check=False)
    if got is None and step(f"create role {ROLE}"):
        got = aws("iam", "create-role", "--role-name", ROLE, "--assume-role-policy-document", json.dumps(trust))
        time.sleep(15)                   # a new role takes a moment before Lambda can assume it
    if step("role policy: put to the bucket, read enabled markers, CloudWatch logs"):
        aws("iam", "put-role-policy", "--role-name", ROLE, "--policy-name", "telemetry-s3",
            "--policy-document", json.dumps(policy))
        aws("iam", "attach-role-policy", "--role-name", ROLE, "--policy-arn",
            "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole")
    return got["Role"]["Arn"] if got else None


def package():
    """Reproducible zip holding telemetry.js as index.js."""
    with open(os.path.join(ROOT, "telemetry.js"), "rb") as f:
        code = f.read()
    buf = io.BytesIO()
    info = zipfile.ZipInfo("index.js", date_time=(2020, 1, 1, 0, 0, 0))
    info.external_attr = 0o100644 << 16
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(info, code, compress_type=zipfile.ZIP_DEFLATED)
    data = buf.getvalue()
    return data, base64.b64encode(hashlib.sha256(data).digest()).decode()


def function(role_arn):
    """Returns the ARN of a published version running the current code (None in plan mode)."""
    data, sha = package()
    with tempfile.NamedTemporaryFile(suffix=".zip", delete=False) as f:
        f.write(data)
    have = aws("lambda", "get-function-configuration", "--region", FN_REGION, "--function-name", FN, check=False)
    if have is None:
        if not step(f"create function {FN} ({FN_REGION}, nodejs24.x, 128 MB, 10 s), CodeSha256 {sha}"):
            return None
        aws("lambda", "create-function", "--region", FN_REGION, "--function-name", FN, "--runtime", "nodejs24.x",
            "--handler", "index.handler", "--role", role_arn, "--memory-size", "128", "--timeout", "10",
            "--zip-file", f"fileb://{f.name}")
        aws("lambda", "wait", "function-active-v2", "--region", FN_REGION, "--function-name", FN)
    versions = aws("lambda", "list-versions-by-function", "--region", FN_REGION, "--function-name", FN)["Versions"] \
        if have is not None or APPLY else []
    for v in reversed(versions):
        if v["Version"] != "$LATEST" and v["CodeSha256"] == sha:
            print(f"ok:   version {v['Version']} already runs this code")
            return v["FunctionArn"]
    if not step(f"publish a new version of {FN}, CodeSha256 {sha}"):
        return None
    aws("lambda", "update-function-code", "--region", FN_REGION, "--function-name", FN, "--zip-file", f"fileb://{f.name}")
    aws("lambda", "wait", "function-updated-v2", "--region", FN_REGION, "--function-name", FN)
    v = aws("lambda", "publish-version", "--region", FN_REGION, "--function-name", FN)
    aws("lambda", "wait", "published-version-active", "--region", FN_REGION, "--function-name", FN,
        "--qualifier", v["Version"])
    return v["FunctionArn"]


def behavior(dist, version_arn):
    got = aws("cloudfront", "get-distribution-config", "--id", dist)
    etag, cfg = got["ETag"], got["DistributionConfig"]
    new = copy.deepcopy(cfg)
    items = new["CacheBehaviors"]["Items"]
    metar = [b for b in items if b["PathPattern"] == "/metar*"]
    if len(metar) != 1:
        sys.exit("expected one /metar* behavior")
    methods = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    wanted = {
        "PathPattern": PATH,
        "TargetOriginId": metar[0]["TargetOriginId"],     # never contacted: the function answers
        "ViewerProtocolPolicy": "https-only",
        "AllowedMethods": {"Quantity": 7, "Items": methods,
                           "CachedMethods": {"Quantity": 2, "Items": ["GET", "HEAD"]}},
        "CachePolicyId": CACHING_DISABLED,
        "Compress": False,
        "SmoothStreaming": False,
        "FieldLevelEncryptionId": "",
        "TrustedSigners": {"Enabled": False, "Quantity": 0},
        "TrustedKeyGroups": {"Enabled": False, "Quantity": 0},
        "LambdaFunctionAssociations": {"Quantity": 1, "Items": [
            {"EventType": "origin-request", "IncludeBody": True,
             "LambdaFunctionARN": version_arn or "<new version>"}]},
        "FunctionAssociations": {"Quantity": 0},
    }
    mine = [i for i, b in enumerate(items) if b["PathPattern"] == PATH]
    if mine:
        current = items[mine[0]]["LambdaFunctionAssociations"]["Items"][0]["LambdaFunctionARN"]
        if current == version_arn:
            print(f"ok:   {PATH} already points at this version")
            return
        items[mine[0]]["LambdaFunctionAssociations"] = wanted["LambdaFunctionAssociations"]
    else:
        items.append(wanted)
    new["CacheBehaviors"]["Quantity"] = len(items)
    others = lambda c: ([b for b in c["CacheBehaviors"]["Items"] if b["PathPattern"] != PATH],
                        {k: v for k, v in c.items() if k != "CacheBehaviors"})
    if others(new) != others(cfg):
        sys.exit("refusing: something other than the /telemetry behavior would change")
    if step(f"CloudFront: {'repoint' if mine else 'add'} the {PATH} behavior (nothing else changes)"):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(new, f)
        aws("cloudfront", "update-distribution", "--id", dist, "--if-match", etag,
            "--distribution-config", f"file://{f.name}")
        aws("cloudfront", "wait", "distribution-deployed", "--id", dist)


def main():
    dist = os.environ.get("CF_DISTRIBUTION_ID") or sys.exit("set CF_DISTRIBUTION_ID")
    bucket()
    behavior(dist, function(role()))
    if not APPLY:
        print("nothing was changed; add --apply to do it")


if __name__ == "__main__":
    main()
