# AWS adapter (design/AWS-CSHARP-ADAPTER-PLAN.md, slice 0). Build context is services/aws-adapter.
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /build
COPY src/ ./src/
RUN dotnet publish src/AwsAdapter/AwsAdapter.csproj -c Release -o /out

FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS runtime
WORKDIR /app
COPY --from=build /out/ ./
# Plain HTTP on port 8080 of the compose network only (the base image's HTTP_PORTS=8080 sets it; ASPNETCORE_URLS was
# removed in slice 1 because it only repeated that and produced a startup warning). AWS_EC2_METADATA_DISABLED stops the
# SDK reading the host's instance identity (plan §3.4); diagnostics off so no diagnostic IPC socket is opened.
ENV AWS_EC2_METADATA_DISABLED=true \
    DOTNET_EnableDiagnostics=0
# Documentation only: the port is never published to the host.
EXPOSE 8080
# The image's built-in non-root user.
USER $APP_UID
ENTRYPOINT ["dotnet", "AwsAdapter.dll"]
