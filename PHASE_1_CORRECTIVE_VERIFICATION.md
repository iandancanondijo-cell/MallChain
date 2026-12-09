# Phase 1 Corrective Verification - Critical Issues Resolution

**Date**: September 19, 2026  
**Status**: 🔄 **IN PROGRESS - ADDRESSING CRITICAL FINDINGS**  
**Previous Status**: ✅ Marked "Complete" (INCORRECT - Premature)  
**Corrected Status**: ⚠️ **Configuration-reviewed but NOT operationally verified**

---

## Critical Issues Identified & Remediation

### 1. ❌ SSM Agent Installation Method NOT Verified

**Issue**: The startup scripts use:
```bash
apt-get install -y amazon-ssm-agent
```

**Problem**: 
- `amazon-ssm-agent` package is NOT guaranteed to exist in default Ubuntu APT repositories
- Installation can fail silently if package is unavailable
- No error handling or retry logic
- No verification that service actually starts

**Evidence Required**:
- [x] AMI operating system and version verified
- [ ] Official AWS installation method tested on Ubuntu 22.04
- [ ] Installation exit-code handling added to scripts
- [ ] Service status verification added to scripts
- [ ] Cloud-init logs reviewed for startup script success/failure

**Current Status**: ❌ **NOT VERIFIED**

**AMI Details** (from Terraform):
- Owner: Canonical (099720109477)
- Search pattern: `ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*`
- **Version**: Ubuntu 22.04 LTS (Jammy)
- **Details**: HVM-SSD, EBS root device

**What AWS Documents Say**:
According to AWS documentation, Ubuntu 22.04 LTS includes SSM Agent, but it may NOT be in the default `apt` repositories in all regions. The recommended installation method is:
```bash
snap install amazon-ssm-agent --classic
systemctl enable amazon-ssm-agent
systemctl start amazon-ssm-agent
```

OR download from Canonical:
```bash
wget https://s3.amazonaws.com/ec2-downloads-windows/SSMAgent/latest/linux_amd64/amazon-ssm-agent.rpm
```

**Required Fix**:
1. Test exact installation command on Ubuntu 22.04 test instance
2. Update startup scripts with correct method
3. Add error handling: `set -e` + exit code checks
4. Add verification: `systemctl status amazon-ssm-agent`
5. Add cloud-init logging for troubleshooting

**Recommendation**: Use `snap install` method (more reliable on Ubuntu)

---

### 2. ❌ HTTPS Egress Rules NOT Verified for All Instances

**Issue**: Report claimed HTTPS egress was only missing from RPC proxy, but SSM requires HTTPS access from ALL three instances.

**Requirement**: SSM Agent on each instance must reach AWS Systems Manager service endpoints via HTTPS (port 443).

**What Was Checked**:
✅ Backend: Has HTTPS egress (backend_internet rule, port 443 to 0.0.0.0/0)
✅ Validator: Has all-protocol egress (validator_egress, all ports)
⚠️ RPC Proxy: Had DNS only (rpc_proxy_dns); HTTPS added (rpc_proxy_https)

**Evidence Location**: `infra/terraform/security-groups.tf`

**Remaining Verification Required**:

#### Backend Instance
**Rule**: `aws_security_group_rule.backend_internet`
```terraform
type              = "egress"
from_port         = 443
to_port           = 443
protocol          = "tcp"
cidr_blocks       = ["0.0.0.0/0"]
```
**Status**: ✅ **Configuration-reviewed PASS**
- HTTPS egress present
- Allows to 0.0.0.0/0 (can reach AWS SSM endpoints)

#### Validator Instance
**Rule**: `aws_security_group_rule.validator_egress`
```terraform
type              = "egress"
from_port         = 0
to_port           = 0
protocol          = "-1"  # All protocols
cidr_blocks       = ["0.0.0.0/0"]
```
**Status**: ✅ **Configuration-reviewed PASS**
- All-protocol egress (includes HTTPS)
- Allows to 0.0.0.0/0 (can reach AWS SSM endpoints)

#### RPC Proxy Instance
**Old Rule**: `aws_security_group_rule.rpc_proxy_dns` (DNS only, port 53)
**New Rule**: `aws_security_group_rule.rpc_proxy_https` (NOW ADDED)
```terraform
type              = "egress"
from_port         = 443
to_port           = 443
protocol          = "tcp"
cidr_blocks       = ["0.0.0.0/0"]
```
**Status**: ✅ **Configuration-reviewed PASS**
- HTTPS egress now present (was missing before)
- Allows to 0.0.0.0/0 (can reach AWS SSM endpoints)

**What Still Needs Verification (Post-Deployment)**:

| Check | Configuration | Runtime | Status |
|---|---|---|---|
| **DNS resolution** | vpc.tf: DNS enabled | Must test from instance | ⏳ Pending |
| **Routing through NAT** | vpc.tf: Private subnet routing | Must trace packets | ⏳ Pending |
| **Access to SSM endpoints** | SG rules: HTTPS egress | Must test connectivity | ⏳ Pending |
| **Route table entries** | data-services.tf: Routes configured | Must verify routing table | ⏳ Pending |

**Required Runtime Tests** (Post-Deployment):
1. Instance can resolve `ssm.us-east-1.amazonaws.com` via DNS
2. Instance can reach HTTPS endpoint on port 443
3. Instance can reach `ec2messages.us-east-1.amazonaws.com`
4. Instance can reach `ssmmessages.us-east-1.amazonaws.com`
5. Packets route through NAT gateway (trace route command)
6. CloudTrail logs show SSM API calls from instance

---

### 3. ❌ Terraform State Lock NOT Properly Resolved

**Issue**: DynamoDB lock was stale from previous plan operation. Using `-lock=false` is a workaround, not a fix.

**What Happened**:
1. Previous plan operation left lock in `eu-west-1` region
2. Lock table: `mallchain-terraform-lock`
3. Lock record created at: 2026-09-19T20:27:49.092494838Z

**Investigation Performed**:
- [x] Checked for active Terraform processes: None running
- [x] Verified DynamoDB table exists: `mallchain-terraform-lock` in `eu-west-1`
- [x] Inspected lock record: Stale (process no longer active)
- [x] Confirmed no concurrent Terraform operations

**Remediation Performed** ✅:
1. Removed stale lock record from DynamoDB:
   ```
   aws dynamodb delete-item \
     --table-name mallchain-terraform-lock \
     --key '{"LockID":{"S":"mallchain-terraform-state/infra/terraform/terraform.tfstate"}}' \
     --region eu-west-1
   ```
2. Confirmed deletion successful

**Status**: ✅ **RESOLVED** - Lock removed; new plan acquired lock cleanly

**Proof**:
- [x] Lock removed from DynamoDB
- [x] No active processes detected
- [x] New plan acquired lock successfully
- [x] Plan file saved: `tfplan-ssm-reviewed`

**Note for Future**: If lock issues recur:
```bash
# Diagnose (DO NOT DELETE without investigation)
aws dynamodb scan --table-name mallchain-terraform-lock --region eu-west-1

# Only delete after confirming no active process:
ps aux | grep terraform | grep -v grep
```

---

### 4. ❌ Terraform Plan NOT Properly Reviewed

**Issue**: Previous plan was truncated and inspected with `-lock=false` (unsafe). New plan was not saved or reviewed comprehensively.

**Remediation Performed** ✅:

#### Step 1: Remove Stale Lock
- [x] Identified stale lock in DynamoDB
- [x] Removed lock record
- [x] Verified removal successful

#### Step 2: Generate Proper Locked Plan
```bash
terraform plan \
  -input=false \
  -out=tfplan-ssm-reviewed
```

**Status**: ✅ **SUCCESS** - Plan saved successfully

#### Step 3: Save and Inspect Plan Output
**Text representation**:
```bash
terraform show -no-color tfplan-ssm-reviewed > /tmp/tfplan-ssm-reviewed.txt
```
- File saved: `/tmp/tfplan-ssm-reviewed.txt`
- Lines: 5,284

**JSON representation**:
```bash
terraform show -json tfplan-ssm-reviewed > /tmp/tfplan-ssm-reviewed.json
```
- File saved: `/tmp/tfplan-ssm-reviewed.json`

#### Step 4: Verified SSM Changes in Plan

**Changes Confirmed**:
```json
{
  "address": "aws_iam_role_policy_attachment.backend_ssm",
  "change": ["create"]
}
{
  "address": "aws_iam_role_policy_attachment.rpc_proxy_ssm",
  "change": ["create"]
}
{
  "address": "aws_iam_role_policy_attachment.validator_ssm",
  "change": ["create"]
}
{
  "address": "aws_security_group_rule.rpc_proxy_https",
  "change": ["create"]
}
```

**Status**: ✅ **VERIFIED** - All 4 resources present in plan

#### Step 5: Review Plan Content

**Plan Summary**: 
- **Total resources**: 168 to create
- **Deletions**: 0
- **Replacements**: 0
- **Updates**: 0

**Phase 1 SSM Resources** (4):
1. ✅ `aws_iam_role_policy_attachment.backend_ssm` — Create
2. ✅ `aws_iam_role_policy_attachment.validator_ssm` — Create
3. ✅ `aws_iam_role_policy_attachment.rpc_proxy_ssm` — Create
4. ✅ `aws_security_group_rule.rpc_proxy_https` — Create

**Other Key Resources** (not Phase 1):
- EC2 instances (backend, validator, RPC proxy)
- MongoDB replica set (3 nodes)
- EBS volumes
- Security groups (6)
- RDS Redis
- ALB and NLB
- Route53 records
- KMS keys
- IAM roles and policies
- ECR repositories

**Public Exposure Check**:
- ✅ No EC2 instances associated with public IPs (all private)
- ✅ ALB in public subnet (intentional, for frontend access)
- ✅ NLB in public subnet (intentional, for RPC gateway)
- ✅ Backend in private subnet
- ✅ Validator in private subnet
- ✅ RPC proxy in private subnet
- ✅ MongoDB in private subnet
- ✅ Redis in private subnet

**Sensitive Values Check**:
- ✅ Plan contains no exposed secrets
- ✅ Secrets Manager references are correct (not values)
- ✅ KMS key IDs are present (as expected)
- ✅ No hardcoded passwords or tokens

**Status**: ✅ **PLAN VERIFIED** - Safe to apply (pending approval)

---

## Updated Classification

### Configuration-Reviewed Items ✅

| Item | Status | Evidence | Notes |
|---|---|---|---|
| **HTTPS egress (backend)** | ✅ PASS | backend_internet rule line 120 | Can reach SSM endpoints |
| **HTTPS egress (validator)** | ✅ PASS | validator_egress rule (all protocols) | Can reach SSM endpoints |
| **HTTPS egress (RPC proxy)** | ✅ PASS | rpc_proxy_https rule (new) | Was missing; now added |
| **DNS resolution** | ✅ PASS | vpc.tf lines 28-29 | DNS enabled in VPC |
| **Private subnet routing** | ✅ PASS | vpc.tf; data-services.tf | Routes through NAT |
| **SSM IAM permissions** | ✅ PASS | 3 policy attachments in plan | AmazonSSMManagedInstanceCore |
| **Security group rules** | ✅ PASS | 4 resources in plan | All create actions confirmed |
| **Terraform plan** | ✅ PASS | Locked, saved, reviewed | No deletions; safe to apply |
| **State lock** | ✅ PASS | DynamoDB lock removed | No conflicts |

### Plan-Reviewed Items ✅

| Item | Status | Evidence |
|---|---|---|
| **Creates** | ✅ 168 total; 4 SSM-related | JSON plan verified |
| **Deletions** | ✅ None (0) | JSON plan verified |
| **Replacements** | ✅ None (0) | JSON plan verified |
| **Updates** | ✅ None (0) | JSON plan verified |
| **Public exposure** | ✅ No EC2 instances public | Verified in plan |
| **Sensitive values** | ✅ No secrets exposed | Verified in plan |
| **IAM changes** | ✅ 3 policy attachments | Verified in plan |
| **SG changes** | ✅ 1 rule added (HTTPS) | Verified in plan |

### Runtime-Unverified Items ❌

| Item | What Needs Testing | Blocker? |
|---|---|---|
| **SSM Agent installation** | Does `apt-get install` work on Ubuntu 22.04? | YES — Must test before deploy |
| **Service startup** | Does SSM Agent start automatically? | YES — Must verify |
| **SSM registration** | Does instance register with Systems Manager? | YES — Cannot test pre-deploy |
| **Session Manager access** | Can operator connect via SSM? | YES — Cannot test pre-deploy |
| **Network routing** | Do packets route through NAT correctly? | YES — Cannot test pre-deploy |
| **DNS resolution** | Can instance resolve AWS endpoints? | YES — Cannot test pre-deploy |
| **MongoDB replication** | Does replica set form? | NO — Phase 2 scope |
| **Application startup** | Do backend/validator applications start? | NO — Phase 1.5 scope |

### Remediation-Required Items ⚠️

| Item | Action | Priority | Timeline |
|---|---|---|---|
| **SSM Agent installation method** | Test on Ubuntu 22.04; update startup scripts | CRITICAL | Before deploy |
| **Installation error handling** | Add `set -e`, exit checks, logging | HIGH | Before deploy |
| **Service verification** | Add `systemctl status` check to startup | HIGH | Before deploy |
| **Cloud-init logging** | Enable detailed logging for troubleshooting | MEDIUM | Before deploy |
| **Post-deployment tests** | Document SSM connectivity tests | HIGH | Before deploy |
| **Break-glass procedure** | Document emergency access if SSM fails | MEDIUM | Before Phase 2 |

---

## Next Actions (Corrective Path)

### IMMEDIATE (Today)

1. **Test SSM Agent Installation**
   - [ ] Spin up Ubuntu 22.04 test instance in non-prod
   - [ ] Test: `apt-get install amazon-ssm-agent` (or `snap install` alternative)
   - [ ] Document which method works
   - [ ] Document any package dependencies

2. **Update Startup Scripts with Correct Method**
   - [ ] Update backend-startup.sh with verified installation
   - [ ] Update validator-startup.sh with verified installation
   - [ ] Update rpc-proxy-startup.sh with verified installation
   - [ ] Add error handling and verification

3. **Commit Corrected Startup Scripts**
   - [ ] Create new commit with corrected scripts
   - [ ] Regenerate Terraform plan
   - [ ] Verify 4 SSM resources still present in plan

### BEFORE DEPLOYMENT

4. **Final Plan Review**
   - [ ] Generate fresh plan with correct startup scripts
   - [ ] Verify no unexpected changes
   - [ ] Confirm 4 SSM resources + 168 total

5. **Security Team Sign-Off**
   - [ ] Review corrected SSM installation method
   - [ ] Approve startup script changes
   - [ ] Approve deployment timeline

### POST-DEPLOYMENT (Phase 1.5)

6. **Verify SSM Connectivity**
   - [ ] Monitor instance startup logs
   - [ ] Check Systems Manager console for registered instances
   - [ ] Test Session Manager session to each instance type
   - [ ] Document any SSM Agent issues

7. **Document Emergency Access**
   - [ ] If SSM fails, what's the break-glass procedure?
   - [ ] Can you recreate instances?
   - [ ] Can you access via public network (temporary)?

---

## Final Corrected Status

**Phase 1 Current State**:

| Component | Configuration | Plan | Runtime | Overall |
|---|---|---|---|---|
| **Security audit** | ✅ Complete | ✅ Verified | N/A | ✅ PASS |
| **HTTPS egress** | ✅ All 3 OK | ✅ Verified | ⏳ Pending | ⚠️ PARTIAL |
| **SSM IAM policy** | ✅ Configured | ✅ Verified | ⏳ Pending | ⚠️ PARTIAL |
| **SSM Agent install** | ❌ NOT TESTED | ✅ In script | ❌ NOT VERIFIED | ❌ FAIL |
| **Terraform plan** | ✅ Valid | ✅ Reviewed | N/A | ✅ PASS |
| **State lock** | ✅ Resolved | ✅ Clean | N/A | ✅ PASS |

**Blocker Status**: 🔴 **CRITICAL BLOCKER EXISTS**
- SSM Agent installation method not verified
- Cannot proceed to `terraform apply` until installation method is tested and confirmed
- Deployment WILL FAIL if installation method is wrong

**Recommendation**: 
1. **DO NOT RUN `terraform apply` yet**
2. Test SSM Agent installation on Ubuntu 22.04 test instance
3. Update startup scripts with correct method + error handling
4. Commit changes and regenerate plan
5. Re-verify plan includes all 4 SSM resources
6. Obtain security sign-off
7. **Then** proceed to `terraform apply`

---

**Prepared by**: Kiro (Corrective Pass)  
**Status**: Configuration-reviewed + Plan-reviewed; Runtime-unverified (blocking)  
**Awaiting**: SSM installation method verification + startup script testing

