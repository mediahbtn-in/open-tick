FROM node:22-alpine
WORKDIR /app
COPY package.json LICENSE ./
COPY bin bin
COPY src src
COPY web web
ENV TICKDESK_HOST=0.0.0.0 TICKDESK_STATE=/data/state.json
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8080
USER node
ENTRYPOINT ["node", "bin/tickdesk.mjs"]
CMD ["serve"]
