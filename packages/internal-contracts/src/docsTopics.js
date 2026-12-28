'use strict';

const DOCS_TOPICS = Object.freeze(
  require('../../../docs/public.json')
    .flatMap((section) => section.pages)
    .filter((page) => page.topic)
    .sort((a, b) => a.topic.order - b.topic.order)
    .map(({ source, topic: { topic, title, description } }) =>
      Object.freeze({ topic, title, description, source }),
    ),
);

const DOCS_TOPIC_IDS = Object.freeze(DOCS_TOPICS.map((entry) => entry.topic));

const findDocsTopic = (topic) => DOCS_TOPICS.find((entry) => entry.topic === topic);

module.exports = {
  DOCS_TOPICS,
  DOCS_TOPIC_IDS,
  findDocsTopic,
};
