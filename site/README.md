# Strike landing page

Static site for the project (served at strike.10labs.casa). `www/` is plain HTML and images, so any static host works.

Run it with Docker (nginx on 127.0.0.1:8080, point a tunnel or proxy at it):

```bash
docker compose up -d
```

Change `www/` and it updates live, no rebuild needed. Set `SITE_PORT` to use another port.
