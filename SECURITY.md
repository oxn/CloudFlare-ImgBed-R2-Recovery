# Security Policy

- Do not expose the Worker publicly without authentication.
- Configure `ADMIN_PASSWORD` and `SESSION_SECRET` as Cloudflare Worker Secrets.
- Use a unique password and a unique random session secret.
- Prefer Cloudflare Access in front of the Worker.
- Never commit `.dev.vars`, secrets, or credentials.
- Before recovery, back up the target database and verify that the Worker is bound to the correct ImgBed R2 and database resources.

For a suspected vulnerability, contact the repository owner privately rather than publishing credentials or exploitable details in an issue.
