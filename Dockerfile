FROM node:22-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app

# copy manifests first so Docker can cache "npm install" when only source changes
COPY package*.json ./

RUN npm install

COPY . .

# the app listens on process.env.PORT (we set PORT=8000 in docker-compose)
EXPOSE 8000

CMD ["npm", "start"]
