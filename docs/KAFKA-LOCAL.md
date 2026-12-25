# Local Kafka foundation — PLAT-P2-001

The owner selected self-hosted Kafka in Docker on 2026-11-02. This development-only broker is independent of the main application Compose deployment. It uses the official JVM image pinned to version4.1.2 and its registry digest, a single combined KRaft broker/controller, persistent named volume,1CPU/1536MiB cap and256–512MiB Java heap. It joins the existing application network; no application container needs recreation. The fixed cluster ID must remain with its volume; never change it to repair startup or delete the volume as an upgrade step.

```
docker compose -f docker-compose.kafka.yml config --quiet
docker compose -f docker-compose.kafka.yml up -d --wait --wait-timeout 180
```

Host clients use `127.0.0.1:29094`; containers on the application network use `idlezero-event-broker:9092`. Port19092 is already used by another project and is preserved. The external network defaults to `idlezero_default`; set KAFKA_DOCKER_NETWORK for a different existing local deployment network. The controller listener is not host-published.

Local listeners use plaintext on loopback and the trusted application Docker network. This is not a production or untrusted-tenant broker deployment: all peers on that network can reach it. Before sharing it with external clients, define and implement authenticated/encrypted listeners and ACLs. There is one broker/one replica; disk/host failure can lose it, and broker restarts temporarily interrupt service. No high-availability or exactly-once application-effect guarantee follows from producer acknowledgements.

Auto topic creation is disabled. Broker defaults are7days and1GiB retention per partition,64MiB segments; these are development bootstrap defaults only. They are not a total disk quota, an instantaneous deletion deadline or an approved business-topic retention contract. No application topics or production events are created by the foundation install. EVI-P1-002's90-day evidence decision is separate from broker replay retention. The owner subsequently selected30days for published business-event replay; infra/kafka/domain-events-topic.json sets idlezero.domain-events.v1 to retention.ms=2592000000, retention.bytes=-1 and LogAppendTime, so backdated payload times or the broker development byte cap do not shorten that policy. Kafka removes eligible closed segments asynchronously, so this is not an exact deletion deadline. Other business topics need explicit reviewed retention and partition settings; disk monitoring and consumer lag/recovery are part of relay delivery, not proven by an empty broker.

`python -B process/review-logs/2026-11-02-kafka-foundation/smoke.py` creates a unique disposable test topic, confirms unique test-topic absence, sends/reads one synthetic record, force-recreates only this broker and verifies the same record survives in the same volume, then removes only its topic. It also reads through the host-advertised listener using a network-host client and checks original containers retain identities/images. It does not publish application events or mark an outbox row dispatched.

To stop, use `docker compose -f docker-compose.kafka.yml stop`. To remove just this service while retaining data, use `docker compose -f docker-compose.kafka.yml down` WITHOUT `--volumes`; it does not remove the external application network. Preserve the previous image/digest and volume for rollback; do not open newer-format logs with an older broker without checking Kafka's downgrade support.

Remaining PLAT-P2-001 work: regression verification of existing transactional producer/outbox integration, approved business topic/consumer contract, fenced lease/retry/ack relay, crash-after-publish deduplication at the consumer, terminal failure handling, tenant authorization, lag/backlog/health and full integration/recovery acceptance. Kafka installation alone closes none of those. No billable cloud resources or managed service is provisioned; any future cost-incurring operation requires a prior estimate and explicit per-action approval.

Sources: [official4.1Docker guide](https://kafka.apache.org/41/getting-started/docker/) and [version4.1.2 single-node example](https://github.com/apache/kafka/blob/4.1.2/docker/examples/docker-compose-files/single-node/plaintext/docker-compose.yml).

Source inspection found current producer transaction/session plumbing in mt-domains.service.ts and existing real-Mongo outbox-atomicity.e2e-spec.ts; the older domain-events.ts header still describes the pre-fix gap. Do not infer missing atomicity from that stale header or rebuild the producer without inspecting those paths. Actual current regression evidence remains required when wiring the relay.

The application relay is not connected to idlezero.domain-events.v1 yet. The30-day topic policy does not delete Mongo pending outbox rows or claim30days of measured operation. Removal of the byte cap means disk use depends on event volume; monitor before real dispatch and do not buy/expand capacity without cost presentation and owner approval.
