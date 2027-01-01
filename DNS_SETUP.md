# Sending domains on a self-hosted instance

Use **Domains → select a domain → Records → Set up DNS automatically**.
The button is available to the first registered user of the instance while
they are an owner or admin of the current team. Manual setup stays available.
This integration uses the providers' APIs directly. It does not grant customers
access to the operator's DNS accounts.

## Configure the dashboard

Set only the credentials you need on the web process. Restart that process
after changing secrets. Leave these variables unset to disable the feature.
Keep signup restricted and secure the operator account before adding credentials.

| Secret | Access |
| --- | --- |
| `DNS_CLOUDFLARE_API_TOKEN` | [Cloudflare token](https://dash.cloudflare.com/profile/api-tokens) with Zone Read and DNS Edit limited to the intended zones. |
| `DNS_VERCEL_TOKEN` | [Vercel token](https://vercel.com/account/tokens) with DNS read and write access. Limit it to the team that owns the domains and use an expiry date. |
| `DNS_VERCEL_TEAM_ID` | Set the owning team's ID for team domains. Omit for personal domains. |

One account context per provider is supported. A Vercel token may permit
more than DNS changes. Review its scope before storing it. If using the
standalone Compose file, put the secrets in a separate, restricted env file
on the `millionsend` service only. Several other services load the common
`.env` file.

1. Add a sending domain and review the detected provider and authoritative zone.
   Only standard Cloudflare or Vercel nameservers are supported. Mixed or
   custom nameservers and unavailable zones require manual setup.
2. Review the proposed DKIM TXT, MAIL FROM MX and SPF TXT. Expand each
   proposed value to inspect it. DMARC starts at `p=none` only if no policy
   was found. Existing and inherited policies stay in force. An uncertain
   lookup leaves DMARC alone.
3. Confirm the additions. The dashboard reads the zone again and refuses a
   changed plan or conflicting records. Only create operations are issued.
   It never updates or deletes records, changes the sending domain's own MX,
   enables receiving or sets up tracking. Avoid simultaneous DNS edits in
   another tool. Provider writes are not atomic.
4. If interrupted, refresh the preview. Check any partial changes at the
   provider before retrying. The team audit log records confirmed creations.
   DNS and SES verification starts again after setup. Propagation can take time.

## Run the same revision on another host

The default branch publishes the fork's image to
`ghcr.io/mamemo-dev/millionsend:edge` after CI passes. Grant the host read
access to the package if private. For a reproducible installation, pin the
same image digest on every process. Use `MILLIONSEND_IMAGE` with
[standalone Compose](deploy/docker-compose.yml), or set the image separately
on each service. The standalone backup image has its own setting,
`MILLIONSEND_BACKUP_IMAGE`.

Before moving, test a database restore in isolation. Preserve
`MASTER_ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`, SES region and credentials,
any object storage or KMS access and the public dashboard and API hostnames.
Drain traffic and stop old writers and workers before the final database copy.
Start the new instance with a single active worker deployment. Verify TLS,
API health, login, DNS preview and bounce and complaint processing through
the [SES mailbox simulator](https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html).
Keep the previous instance stopped while evaluating the new one. Reconcile
any new writes before rolling back.

## Optional content monitoring

The built-in [content monitor](https://docs.millionsend.com/self-hosting#content-monitoring-optional)
works independently of DNS setup. Leave `ABUSE_JUDGE=off` for normal setup.
Local deterministic checks still run. The judge scores abuse risk, not
deliverability. Review the [pinned version's data flow](SELF_HOSTING.md)
and the provider's [data processing agreement](https://typesafe.ai/legal/data-processing)
before enabling it. Check retention, processing locations, subprocessor
disclosures and the privacy notice.

For an isolated pilot, use a test database, synthetic messages and attachments, and the SES
mailbox simulator. Keep production traffic out of the pilot. Set these options
on the app and worker and inject `ABUSE_JUDGE_API_KEY` as a secret.

```dotenv
ABUSE_JUDGE=typesafe
ABUSE_JUDGE_MODEL=jev-1.13.0
ABUSE_VISION=off
MONITOR_AUTO_HOLD=false
MONITOR_AUTO_PAUSE=false
```

TypeSafe receives sender headers, team and domain context, the subject,
up to 6,000 characters of visible text, link information and attachment
metadata. Even with vision off, the worker can include up to 4,000 characters
of extracted attachment text and 20 additional link, QR or payment rows.
Some sensitive values are masked. Guest names, phone numbers and postal
addresses may remain. Leave the shared inbox domain unset for this pilot
to avoid additional name checks.

Review scores and false positives in **Trust & safety**. Check the effective
settings there because saved console settings override the environment.
With automatic holds effectively disabled, ordinary outbound messages skip
the pre-SES judge gate. With holds enabled, early sends can wait for a
verdict. Outages can then park mail from young domains and domains of
unknown age. A different `ABUSE_JUDGE_BASE_URL` must implement TypeSafe's
`/v1/systemone` contract. To end the pilot, set `ABUSE_JUDGE=off`, remove
the key, restart the test processes and review any parked mail.
