FROM node:22-alpine

WORKDIR /app

# copy manifests first so Docker can cache "npm install" when only source changes
COPY package*.json ./

RUN npm install

COPY . .

# multer writes temporary upload files to ./public/temp before pushing to Cloudinary.
# this folder isn't tracked by git (empty dirs aren't committed), so create it in the image
RUN mkdir -p public/temp

# the app listens on process.env.PORT (we set PORT=8000 in docker-compose)
EXPOSE 8000

CMD ["npm", "start"]
