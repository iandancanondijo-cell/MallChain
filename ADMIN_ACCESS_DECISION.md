# Admin Access Method Evaluation - Phase 1 Decision Document

**Date**: September 19, 2026  
**Status**: ⏳ **DECISION PENDING** (analysis only; not implemented yet)  
**Scope**: Three options for administrative access to private EC2 instances

---

## Context: The Blocker

**Current State**: No admin access method configured in Terraform
- ❌ No SSH key pair
- ❌ No security group port 22 ingress
- ❌ No bastion host
- ❌ No SSM IAM permissions
- ❌ No documented access procedure

**Consequence**: Instances unreachable after deployment without remediation

---

## Option A: AWS Systems Manager (SSM) Session Manager

### Overview
Use AWS Systems Manager Session Manager to connect to instances through AWS console or CLI, without SSH keys or security group changes.

### Configuration Review: What Exists

✅ **NAT Gateway Configured**
- **Source**: `infra/terraform/vpc.tf` line 26
- **Configuration**: `enable_nat_gateway = true`
- **Production mode**: `single_nat_gateway = var.environment != "production"` → Multiple NAT gateways in production
- **Finding**: ✅ Outbound internet connectivity available via NAT

✅ **Private Subnets Configured**
- **Source**: `infra/terraform/vpc.tf` lines 17-23
- **Backend subnet**: 10.0.1.0/20 (can reach internet via NAT)
- **Validator subnet**: 10.0.3.0/20 (can reach internet via NAT)
- **RPC proxy subnet**: 10.0.1.0/20 (can reach internet via NAT)
- **Finding**: ✅ Private subnets route through NAT gateway

✅ **IAM Instance Profiles Attached**
- **Backend**: `aws_iam_instance_profile.backend_ec2` attached (iam.tf line 51)
- **Validator**: `aws_iam_instance_profile.validator_ec2` attached (iam.tf line 123)
- **RPC Proxy**: `aws_iam_instance_profile.rpc_proxy_ec2` attached (iam.tf line 174)
- **Finding**: ✅ All instances have IAM instance profiles

### Critical Dependencies: What MUST Be Verified

#### 1. ❌ SSM Agent in AMI (UNVERIFIED)

**Question**: Does the selected Ubuntu 22.04 LTS AMI include SSM Agent?

**Evidence Source**: `infra/terraform/modules/backend-ec2/main.tf` lines 45-58
```terraform
data "aws_ami" "ubuntu_lts" {
  most_recent = true
  owners      = ["099720109477"] # Canonical
  filter { name = "name"; values = ["ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*"] }
  filter { name = "virtualization-type"; values = ["hvm"] }
  filter { name = "root-device-type"; values = ["ebs"] }
}
```

**Finding**: ⚠️ **UNVERIFIED** — Terraform selects "latest" Ubuntu 22.04 Canonical AMI
- Ubuntu standard AMIs do NOT include SSM Agent by default
- SSM Agent must be installed via user-data script or custom AMI
- Current startup scripts (backend-startup.sh, validator-startup.sh, rpc-proxy-startup.sh) do not install SSM Agent
- **Evidence**: Checked `infra/terraform/userdata/backend-startup.sh` — no SSM Agent installation

**Status**: ❌ **CRITICAL GAP** — No SSM Agent in startup process

**What's Needed**:
```bash
# Add to user-data scripts:
apt-get update
apt-get install -y amazon-ssm-agent
systemctl enable amazon-ssm-agent
systemctl start amazon-ssm-agent
```

---

#### 2. ❌ IAM Permissions for SSM (UNVERIFIED)

**Question**: Do the IAM roles grant required permissions for SSM?

**Evidence Source**: `infra/terraform/iam.tf` (all 3 roles reviewed)

**Backend IAM Role Permissions**:
- Lines 27-49: `backend_secrets` policy (Secrets Manager + KMS)
- Lines 52-67: `backend_cloudwatch` policy (CloudWatch only)
- **Missing**: `ssm:UpdateInstanceInformation`, `ec2messages:*`, `ssmmessages:*`

**Validator IAM Role Permissions**:
- Lines 103-127: `validator_cloudwatch` policy (CloudWatch only)
- Lines 130-149: `validator_kms` policy (KMS only)
- **Missing**: SSM permissions

**RPC Proxy IAM Role Permissions**:
- Lines 164-177: `rpc_proxy_cloudwatch` policy (CloudWatch only)
- **Missing**: SSM permissions

**Finding**: ❌ **NO SSM PERMISSIONS CONFIGURED**

**AWS Reference**: `AmazonSSMManagedInstanceCore` managed policy required
- Actions: `ssm:UpdateInstanceInformation`, `ec2messages:GetMessages`, `ssmmessages:CreateControlChannel`, etc.
- **Status**: These are NOT in the current policies

**What's Needed**:
```terraform
resource "aws_iam_role_policy_attachment" "backend_ssm" {
  role       = aws_iam_role.backend_ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
# Repeat for validator_ec2 and rpc_proxy_ec2 roles
```

---

#### 3. ⚠️ Security Group Egress for HTTPS (PARTIALLY VERIFIED)

**Question**: Can instances reach AWS SSM services via HTTPS?

**Evidence Source**: `infra/terraform/security-groups.tf`

**Backend Egress Rules**:
- Line 82-87: Port 26657 to validator (TCP)
- Line 89-94: Ports 27017-27019 to data (TCP)
- Line 96-101: Port 6379 to data (TCP)
- Line 103-108: Port 53 DNS (UDP)
- Line 110-115: Port 443 HTTPS to 0.0.0.0/0 ✅

**Finding**: ✅ **Backend has HTTPS egress to 0.0.0.0/0**
- Allows HTTPS traffic to AWS SSM endpoints

**Validator Egress Rules**:
- Line 153-158: All protocols to 0.0.0.0/0 ✅

**Finding**: ✅ **Validator has all-protocol egress**
- Allows HTTPS to AWS SSM endpoints

**RPC Proxy Egress Rules**:
- Line 208-213: Port 53 DNS (UDP)
- No explicit HTTPS rule found
- **Finding**: ⚠️ **RPC Proxy may NOT have HTTPS egress**

**Status**: ⚠️ **PARTIAL** — Backend and validator can reach HTTPS; RPC proxy needs review

---

#### 4. ✅ DNS Support for SSM (VERIFIED)

**Question**: Can instances resolve AWS service hostnames?

**Evidence Source**: `infra/terraform/vpc.tf` lines 28-29
```terraform
enable_dns_hostnames = true
enable_dns_support   = true
```

**Finding**: ✅ **DNS support enabled**
- Instances can resolve hostnames like `ssm.us-east-1.amazonaws.com`
- NAT gateway provides DNS resolution via VPC+ (Route53)

**Status**: ✅ **VERIFIED** — DNS resolution available

---

#### 5. ⚠️ VPC Endpoints for SSM (UNVERIFIED)

**Question**: Are VPC endpoints configured for SSM services?

**Evidence Source**: Root Terraform files searched for `aws_vpc_endpoint`
- **Finding**: ❌ **NO VPC endpoints defined**

**SSM Service Endpoints Needed** (if VPC endpoints required):
- `ssm` — Systems Manager service
- `ec2messages` — EC2 messages service
- `ssmmessages` — SSM messages service

**Current Configuration**: Instances reach SSM via NAT gateway + HTTPS
- This works but adds internet routing (less secure than VPC endpoints)
- VPC endpoints are NOT configured but are NOT strictly required if NAT works

**Status**: ⚠️ **UNVERIFIED** — Connectivity will use NAT; VPC endpoints not configured (optional but recommended)

---

#### 6. ❌ SSM Registration (NOT TESTABLE WITHOUT DEPLOYMENT)

**Question**: Will instances successfully register with SSM after deployment?

**Dependencies**:
- SSM Agent installed ❌ (missing from user-data)
- IAM permissions granted ❌ (missing from IAM policy)
- Network connectivity established ⚠️ (partially verified, RPC proxy concern)

**Status**: ❌ **NOT TESTABLE** — Cannot verify without `terraform apply` + runtime execution

---

### SSM Option Summary

| Requirement | Status | Evidence | Gap |
|---|---|---|---|
| **NAT Gateway** | ✅ Configured | vpc.tf line 26 | None |
| **Private subnets** | ✅ Configured | vpc.tf lines 17-23 | None |
| **IAM instance profiles** | ✅ Attached | iam.tf lines 51, 123, 174 | None |
| **IAM SSM permissions** | ❌ Missing | iam.tf (no SSM actions) | **MUST ADD** |
| **SSM Agent in AMI** | ❌ Missing | backend-startup.sh (no install) | **MUST ADD** |
| **Security group HTTPS** | ⚠️ Partial | sg rules (backend/validator OK; RPC proxy?) | **VERIFY RPC** |
| **DNS support** | ✅ Enabled | vpc.tf lines 28-29 | None |
| **VPC endpoints** | ❌ Optional | No VPC endpoints defined | Optional (use NAT) |

### SSM Implementation Effort

**Required Changes** (blocking):
1. Add SSM Agent installation to all 3 startup scripts (3 × 2 lines)
2. Add AmazonSSMManagedInstanceCore IAM policy to all 3 roles (3 × 3 lines)
3. Verify RPC proxy HTTPS egress rule (1 line check)

**Total Terraform Changes**: ~15 lines
**Time Estimate**: 2-3 hours (including testing)

### SSM Risks & Assumptions

**Risks**:
- ⚠️ SSM Agent startup timing (must be running before SSM attempts to connect)
- ⚠️ SSM relies on NAT gateway (if NAT fails, SSM access fails)
- ⚠️ No offline/break-glass access if NAT gateway unreachable
- ⚠️ SSM Agent security updates require instance reboots

**Assumptions**:
- Assumes Ubuntu 22.04 can install SSM Agent via apt
- Assumes startup script runs before SSM registration attempt
- Assumes NAT gateway remains operational

---

## Option B: SSH with Bastion Host

### Overview
Create a bastion host in public subnet to SSH-jump to private instances via SSH keys.

### Configuration Review: What Exists

❌ **No SSH Key Pair Configured**
- No `aws_key_pair` resource in Terraform
- No `key_name` parameter on any EC2 instance
- **Finding**: ❌ SSH keys must be created

❌ **No Bastion Security Group**
- Reviewed all 6 security groups in `infra/terraform/security-groups.tf`
- No security group for bastion host
- **Finding**: ❌ Bastion security group must be created

❌ **No Bastion EC2 Instance**
- Reviewed all modules in `infra/terraform/modules/`
- No bastion instance defined
- **Finding**: ❌ Bastion EC2 module must be created

❌ **No Port 22 Ingress Rules**
- Backend SG: No port 22 rule
- Validator SG: No port 22 rule
- Data SG: No port 22 rule
- **Finding**: ❌ SSH ingress rules must be added

### SSH Implementation Requirements

**Must Create** (all new):
1. `aws_key_pair` resource (2-3 lines)
2. Bastion EC2 instance module (30-50 lines)
3. Bastion security group (10-15 lines)
4. SSH ingress rules on backend/validator/data SGs (3 rules × 5 lines)
5. SSH startup configuration (authorized_keys setup)
6. Operational documentation (bastion jump procedure)

**Total Terraform Changes**: ~100+ lines
**Time Estimate**: 3-5 days (design, implement, test)

### SSH Risks & Assumptions

**Risks**:
- ⚠️ Bastion host becomes single point of failure
- ⚠️ SSH key rotation becomes operational burden
- ⚠️ Key compromise exposes all instances
- ⚠️ Bastion host itself must be hardened and monitored
- ⚠️ Network latency from jump host

**Assumptions**:
- Assumes SSH key can be securely generated and stored
- Assumes bastion host can be reliably accessed
- Assumes key rotation policy will be enforced

---

## Option C: Hybrid (SSH + SSM)

### Overview
Combine SSH (for automated access) and SSM (for break-glass emergency access).

### Configuration Requirements
- All SSM requirements (above)
- All SSH requirements (above)
- Coordination between both methods

### Hybrid Effort
**Total Changes**: SSM (~15 lines) + SSH (~100+ lines) = ~115 lines
**Time Estimate**: 5-7 days (parallel work on both)

### Hybrid Risks
- Complexity of managing two access methods
- Operational confusion (which method to use when?)
- Key + SSM Agent management burden

---

## Recommendation Matrix

| Criterion | SSM | SSH + Bastion | Hybrid |
|---|---|---|---|
| **Implementation time** | 2-3 hours | 3-5 days | 5-7 days |
| **Terraform complexity** | Low (15 lines) | High (100+ lines) | Very High (115 lines) |
| **Operational simplicity** | Medium | Medium | Complex |
| **Security posture** | Good | Good | Excellent |
| **Single point of failure** | NAT gateway | Bastion host | Multiple |
| **Cost** | Minimal | +$30-50/mo (bastion) | +$30-50/mo |
| **Break-glass access** | Via NAT | Direct SSH | Both methods |
| **Prerequisites met** | ⚠️ 50% (missing agent + IAM) | ❌ 0% (no infrastructure) | ⚠️ 50% + ❌ 0% |

---

## Critical Finding: Readiness Assessment

### SSM Readiness: ⚠️ **NOT READY** (50% of dependencies missing)
- ✅ Network layer ready (NAT, subnets, DNS)
- ❌ Agent layer missing (SSM Agent not installed)
- ❌ IAM layer missing (permissions not granted)
- ⚠️ Security group layer partial (RPC proxy HTTPS needs verification)

**Gap to Operational**: Add SSM Agent install + IAM policy (small gap, 2-3 hours)

### SSH Readiness: ❌ **NOT READY** (0% of infrastructure exists)
- ❌ Key management not established
- ❌ Bastion not designed or planned
- ❌ Security group rules not created
- ❌ SSH authorized_keys setup missing

**Gap to Operational**: Design and implement entire bastion infrastructure (3-5 days)

### Hybrid Readiness: ❌ **NOT READY** (both components needed)

---

## Evidence Still Required Before Sign-Off

### For SSM Viability:
- [ ] **Runtime verification** that SSM Agent can be installed via user-data (test on Ubuntu 22.04)
- [ ] **Testing** SSM connectivity after deployment (cannot verify pre-deployment)
- [ ] **Confirmation** RPC proxy HTTPS egress rule is sufficient
- [ ] **Operational documentation** for SSM access procedure
- [ ] **Testing** NAT gateway + SSM Agent interaction

### For SSH Viability:
- [ ] **Design** of bastion architecture (public subnet, size, hardening)
- [ ] **Key management procedure** (generation, storage, rotation, revocation)
- [ ] **Operational runbook** for SSH bastion access
- [ ] **Security review** of bastion configuration

---

## Decision Framework

### If SSM is Approved:
1. Add SSM Agent installation to user-data scripts
2. Add AmazonSSMManagedInstanceCore IAM policy attachment
3. Verify RPC proxy HTTPS egress
4. Document SSM Session Manager access procedure
5. **Timeline**: 2-3 hours + testing

### If SSH is Approved:
1. Design bastion architecture
2. Create SSH key pair resource
3. Create bastion EC2 module
4. Add SSH security group rules
5. Implement authorized_keys setup
6. Document SSH bastion access procedure
7. **Timeline**: 3-5 days

### If Hybrid is Approved:
1. Do both SSM and SSH
2. **Timeline**: 5-7 days

---

## Status & Next Steps

**Current Status**: ⏳ **AWAITING DECISION**

**Recommended Next Action** (per user guidance):
> "Evaluate SSM first, but do not implement it blindly. Confirm the private-subnet connectivity and instance-profile design before treating SSM as a viable administrative access solution."

**What That Means**:
1. **Verify** SSM Agent installation in startup script will work
2. **Confirm** IAM permissions are the correct AWS managed policy
3. **Test** that instances can reach SSM endpoints via NAT + HTTPS
4. **Document** all assumptions and untested dependencies
5. **Only then**: Recommend SSM as viable solution

---

## Conclusion

### SSM Evaluation
- ✅ Network infrastructure EXISTS (NAT, subnets, DNS)
- ❌ Application layer MISSING (SSM Agent, IAM permissions)
- ⚠️ Gap is SMALL (2-3 hours to add missing components)
- ⚠️ Runtime verification NOT YET POSSIBLE (requires deployment)

**Verdict**: SSM is **TECHNICALLY VIABLE but INCOMPLETE** — requires installation of agent and IAM policy before deployment

### SSH Evaluation
- ❌ Bastion infrastructure DOES NOT EXIST
- ❌ SSH key management NOT ESTABLISHED
- ❌ Gap is LARGE (3-5 days to design and implement)

**Verdict**: SSH would require **SUBSTANTIAL NEW INFRASTRUCTURE**

### Recommendation
**Proceed with SSM evaluation**: Complete the missing components (agent install + IAM policy), then verify functionality post-deployment before full sign-off.

---

## Implementation Checklist (SSM Path)

### Changes to Terraform (Required)

**File**: `infra/terraform/userdata/backend-startup.sh`
```bash
# Add after apt-get update:
apt-get install -y amazon-ssm-agent
systemctl enable amazon-ssm-agent
systemctl start amazon-ssm-agent
```

**File**: `infra/terraform/userdata/validator-startup.sh`
```bash
# Add SSM Agent installation (same as above)
```

**File**: `infra/terraform/userdata/rpc-proxy-startup.sh`
```bash
# Add SSM Agent installation (same as above)
```

**File**: `infra/terraform/iam.tf`
```terraform
# Add to all 3 IAM roles (backend_ec2, validator_ec2, rpc_proxy_ec2):
resource "aws_iam_role_policy_attachment" "ssm_managed_instance_core" {
  role       = aws_iam_role.backend_ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
```

### Verification (Post-Deployment)
- [ ] Instances appear in SSM Fleet Manager console
- [ ] Session Manager successfully starts session
- [ ] Can execute commands via Session Manager
- [ ] CloudTrail logs SSM session activity

### Documentation (Required)
- [ ] Operator procedure: "How to access instances via SSM"
- [ ] Troubleshooting guide: "SSM connection fails"
- [ ] Emergency access procedure: "If SSM fails, use [backup method]"

---

**Status**: ⏳ **DECISION DOCUMENT COMPLETE** — Awaiting approval decision

