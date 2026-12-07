# Problem Statement — Real-Time Cloud Cost Waste

*Extracted from the Tesseract project (README + DEMO_PITCH) and generalised so it can be reused. Nothing here is tied to Tesseract's code; the cloud provider is left open.*

---

## One-line version

Teams find out about cloud cost waste too late, with too little context, and fix it by hand. By the time someone sees the spike, the money is already spent.

## Short version (for an abstract or submission form)

Organisations lose a significant share of their cloud spend to idle compute, forgotten storage and runaway serverless workloads. Native billing tools look backwards: a cost spike typically shows up on a chart about a day later, after the money is gone. Alerts that do fire are static thresholds with no explanation, so engineers have to dig through monitoring consoles to work out *why* costs moved and then fix the problem manually. What's needed is a system that watches cloud usage continuously, separates real anomalies from normal fluctuation, explains each one in plain language, and safely fixes what it can, with human approval and rollback for anything risky.

---

## Full problem statement

### Background

Cloud spending is elastic by design. That makes it easy to start resources and easy to forget them. Tesseract's pitch cites a figure of 30%+ of cloud spend being wasted *(an unsourced claim; verify it and cite a current industry survey before reuse)*. The waste comes from a small set of recurring patterns:

| Waste pattern | What it looks like |
|---|---|
| Idle / "zombie" compute | VMs left running with near-zero CPU |
| Runaway serverless | A bug or recursive loop drives function invocations far above normal |
| Orphaned storage | Disks or volumes no longer attached to anything |
| Unexpected traffic / egress | Network usage suddenly several times its baseline |
| General cost spikes | A resource's hourly cost jumps well above its average |
| Ungoverned assets | Resources with no owner or environment labels, so nobody is accountable |

### Problem 1: Detection is too slow

Native tools (cloud billing consoles, cost explorers, weekly recommendation engines) report on spend that has already happened. Billing data usually lags by hours to a day. A runaway function can burn a large amount over a weekend before anyone looks.

### Problem 2: Alerts have no context

Static threshold alerts fire without saying what changed, why it matters or what to do. They can't tell a genuine anomaly from a normal traffic peak, so they create noise and teams learn to ignore them.

### Problem 3: Fixing it is manual

Even after a problem is spotted, an engineer has to investigate (open monitoring, check metrics, find the resource) and then act by hand: stop the VM, cap the function, delete the disk. That takes time and depends on someone being available.

### Problem 4: Automation is risky without guardrails

Automatically stopping or deleting cloud resources can cause outages if it hits production or a service that is growing. Teams won't trust automation unless it respects protection tags, asks for approval on risky actions, keeps an audit trail and can roll back.

### Problem 5: Poor visibility and governance

Teams lack a single view of where money goes, when problems tend to happen, how much has been saved, and how compliant the estate is (labels, unattached resources and so on). They also can't easily see the savings from a change, such as a smaller machine type, before making it.

---

## Who is affected

- **DevOps / platform / SRE engineers**, who get noisy alerts and do the manual investigation and clean-up
- **FinOps and engineering managers**, who are accountable for cloud budgets and need forecasts, savings evidence and compliance reporting
- **Finance / leadership**, who see overspend only after the bill arrives

---

## Objectives (what a solution must do)

1. **Monitor continuously.** Collect usage and cost signals every few minutes, not daily.
2. **Detect real anomalies.** Use statistical or ML methods that learn each resource's normal behaviour, to cut false positives from fixed thresholds.
3. **Explain each anomaly** in plain language: what happened, why it matters, what was done, its cost impact, and how confident the system is.
4. **Fix things safely.** Take corrective actions (stop, cap, clean up, label) on its own for clear-cut cases, and require human approval for risky ones.
5. **Be reversible and auditable.** Log every action, allow rollback, and respect protection rules (e.g. production or "do-not-terminate" tags, growing services).
6. **Notify** the right people where they already work (e.g. Slack or Teams), with approve/reject options.
7. **Provide visibility.** Live dashboard with cost trends, forecasts, savings tracking, budgets, a compliance score and what-if savings estimates.

## Success measures

- Time from cost anomaly to detection: **minutes**, not hours or days
- Share of alerts that are real problems (low false-positive rate)
- Monthly savings achieved and projected, attributable to specific actions
- Time from detection to fix, and the share fixed without manual work
- Zero unintended disruption to protected or production workloads
- Compliance score trend (labelling, orphaned resources)

## Out of scope / constraints to decide per project

- Which cloud provider(s): Tesseract targeted GCP, but the problem applies equally to AWS and Azure
- Whether real billing exports are used or cost is estimated from usage and list prices
- How much autonomy is acceptable (fully automatic vs. approval for everything)
- Data retention period (Tesseract used 30 days)

---

## Positioning against existing tools (from the original pitch)

> Native recommendation tools (e.g. GCP Active Assist) are mainly periodic batch recommendations for long-term planning. The gap is a near-real-time pipeline that catches and stops an incident, like a recursive function loop, while it is still happening.
