# {{SITE}} Auto Accounts

Private automation for creating {{SITE}} accounts.

## Local

```bash
pip install -r requirements.txt
python -m patchright install chromium
python {{site}}_auto_accounts.py -n 1 -v
```

## GitHub Actions

Workflow runs on `workflow_dispatch` and creates test accounts.
