# 02. Hourly cloud hosts: what a part-time monitor really costs

The monitor needs one small Linux machine with a headed Chromium under xvfb, the same setup that loaded all three catalog pages on Azure (round 2, doc 10). It does not need a proxy. Round 2 showed the block is per client, not per network.

## Does shutting down stop billing?

| Host | Billing unit | Powered off (stopped) | To stop paying compute | Cold start to running |
|---|---|---|---|---|
| **Fly.io Machines** | per second while running | only the root filesystem: $0.15/GB/month ("Only the Machine's root file system is billed while it's stopped") | **stop** the Machine (API call) | "usually well under a second" for the Machine; plus 5 to 10 s for the browser |
| **AWS EC2** | per second, 60 s minimum (Linux) | compute not billed; EBS disk still billed ($0.08/GB/month gp3) and any Elastic IP held | **stop** the instance | about 30 to 60 s |
| **Google Compute Engine** | per second, 1 min minimum | vCPU/RAM not billed; persistent disk and reserved static IP still billed | **stop** the instance | about 30 to 60 s |
| **Azure VMs** | per second | "Stopped" from inside the OS **still bills compute**; only "Stopped (deallocated)" stops it; disk still billed | **deallocate** (portal or API), not shut down | about 60 to 120 s |
| **DigitalOcean Droplets** | per second, 60 s minimum | **billed in full** while powered off | **destroy**, then recreate from a snapshot ($0.06/GB/month) | about 60 s plus restore |
| **Hetzner Cloud** | hourly, partial hours rounded up, monthly cap | **billed in full** while powered off | **delete** (and delete any Primary IP), then recreate from a snapshot | about 60 s plus restore |
| GitHub Actions | per minute (free on public repos) | n/a | n/a | queue delay, minutes |

Sources (fetched Dec 8, 2026):
* [Fly.io pricing](https://docs.fly.io/about/pricing) and [Machines overview](https://docs.fly.io/machines/overview)
* [Hetzner Cloud plans and FAQ](https://www.hetzner.com/cloud/regular-performance)
* DigitalOcean pricing and billing docs
* [AWS EC2 on-demand](https://aws.amazon.com/ec2/pricing/on-demand/) and EBS docs
* [t4g.small list price](https://calculator.holori.com/aws/ec2/t4g.small/us-east-1)
* [GitHub Actions terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions)

GCP and Azure stop/deallocate behaviour is from their standard docs and was not re-fetched today. Re-check every price before buying.

**GitHub Actions is not a production option.** The terms forbid using hosted runners for "any other activity unrelated to the production, testing, deployment, or publication of the software project", and specifically for use "as part of a serverless application". A shop monitor running on a schedule is that. Scheduled workflows can also start minutes late. Actions stays what it was in this investigation: a test bench.

## Cost per schedule (computed)

`node round3/schedule/cost.mjs` gives a month of running hours on the Pacific clock (January 2027) and applies each host's billing rule:

| Schedule | h/mo | Fly 2 GB | **Fly 4 GB** | AWS t4g.small 2 GB | AWS t4g.medium 4 GB | DO 2 GB | Hetzner CPX11 US 2 GB | Hetzner CX23 EU 4 GB |
|---|---|---|---|---|---|---|---|---|
| A. Tue 8:15 to 9:45 | 6.7 | $0.42 | $0.53 | $0.79 | $0.90 | $0.30 | $0.28 | $0.12 |
| B. Mon and Tue 8:15 to 9:45 | 13.3 | $0.54 | $0.76 | $0.93 | $1.15 | $0.42 | $0.60 | $0.22 |
| **C. Mon to Thu 8:15 to 9:45** | **26.7** | $0.79 | **$1.23** | $1.22 | $1.67 | $0.66 | $1.09 | $0.39 |
| D. Mon to Fri 7:00 to 11:00 | 87.5 | $1.90 | $3.34 | $2.55 | $4.02 | $1.74 | $2.77 | $0.95 |
| E. Mon to Fri 6:00 to 18:00 | 255.5 | $4.99 | $9.19 | $6.21 | $10.50 | $4.74 | $8.25 | $2.77 |
| F. 24/7 | 744 | $13.65 | $25.88 | $16.22 | $28.72 | $13.29 | $19.43 | $6.47 |

What is included:
* stopped-disk or snapshot storage;
* Hetzner's round-up of partial hours (a 100-minute session bills 2 hours);
* AWS public IPv4 while running ($0.005/h).

EUR is converted at 1.08.

What is not included:
* Bandwidth. A 20-second poll of a catalog page is about 0.3 to 0.5 MB with images blocked, so 26.7 h is under 2.5 GB a month. That is inside every host's free allowance (AWS 100 GB, Hetzner 1 TB or more, DigitalOcean 1 TB or more), or about $0.05 on Fly at $0.02/GB.
* The Cloudflare orchestrator, which runs on the existing Workers account. Cron triggers are included in the plan.

## Choices that matter more than the price

* **Every option on the recommended schedule costs under $1.70 a month, even with 4 GB.** Price does not decide this; simplicity and start-up speed do.
* **Stop/start hosts (Fly.io, AWS, GCP, Azure deallocate)** keep the machine. No rebuild, no image drift and no snapshot restore each morning. Hetzner and DigitalOcean must delete and recreate a server around 18 times a month. That works through their API, but it is more moving parts and about a minute more start-up, and a failed create on a drop morning is a missed drop.
* **Fly.io starts in under a second from stopped.** That is the only host fast enough for the Discord wake (doc 03) to matter.
* **Network:** each host egresses from its own datacenter range. Round 2 measured only Azure (GitHub runner) with the headed browser. The block was per client, so another host is expected to behave the same, but this is **not yet measured**. The first step on any chosen host is one approved headed load of `/store/accessories/` that stops at any denial.
* **Hetzner US** (CPX11) showed "currently unavailable" on the plan page when fetched. Its cheap CX23 is EU-only; that is fine for latency, since Akamai serves from a nearby edge.

## Resources (measured in the soak)

* During the 30-minute soak, Chromium plus Node used **1.62 to 1.72 GB of summed RSS** on a 16 GB runner. Summed RSS over-counts pages shared between Chromium processes, and Chromium uses more when memory is plentiful, so the real need is lower.
* That was not measured on a 2 GB machine. Plan on **4 GB**, which adds about $0.45 a month on schedule C, or prove 2 GB in the first host test.
* CPU stayed at 10 to 36% (summed per-process average on 4 cores), and the load average stayed under 1.1.
* One or two shared vCPUs are enough.
