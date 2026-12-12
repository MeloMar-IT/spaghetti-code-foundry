# Java layer (#1459): a JDK on the base run image. No Maven or Gradle: projects use their wrappers.
ARG BASE_IMAGE=scf-run:base
ARG JAVA_VERSION

FROM eclipse-temurin:${JAVA_VERSION}-jdk AS jdk

FROM ${BASE_IMAGE}
COPY --from=jdk /opt/java/openjdk /opt/java/openjdk
ENV JAVA_HOME=/opt/java/openjdk PATH=/opt/java/openjdk/bin:$PATH
USER node
