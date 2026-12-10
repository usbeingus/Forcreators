# Chime: payment alerts for creators
Needs Node.js 18+. No packages to install.

    node server.js        # then open http://localhost:3000

Deploy to any Node host (Render, Railway, a VPS). Set PORT if needed. Data is saved in data.json, so use a host with a persistent disk, or move storage to a database later.

Hook URL accepts POST with JSON {"message": "..."}, plain text, or form field "message".
Only credit alerts are read; OTPs and debits are ignored. SMS text is never stored.
