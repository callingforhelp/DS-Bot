---
id: example-refund
version: '1'
status: published
effective_from: '2020-01-01'
effective_to: null
locale: zh-CN
kind: policy
limits:
  refund:
    max_auto_cny: 20
  compensation:
    max_auto_cny: 10
escalate_when: []
approved_by: fixture-reviewer
---
# Example only: refund policy
Fixture policy for tests, not a real tenant policy. 示例退款规则：退款金额不超过20元。
