# Prep404 Admin CMS, Academic & Blueprint Management Service (`prep404-cms-service`)

Standalone Prep404 microservice running on port `4046` behind `prep404-gateway` (`:4040`).

## Local Development
```bash
cp .env.example .env
npm install
npm run dev
```

## Production Build & Docker
```bash
npm run build
docker build -t prep404-cms-service:latest .
```

## Health Check
`GET http://localhost:4046/health`
