const baseUrl = process.env.API_BASE_URL || "http://localhost:3000";
const token = process.env.SMOKE_TOKEN;
const endpoint = new URL("/api/notifications/unread-count", baseUrl);

async function main() {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const response = await fetch(endpoint, { headers });

  if (!token) {
    if (response.status !== 401) {
      throw new Error(
        `Expected unauthenticated GET ${endpoint.pathname} to return 401, received ${response.status}`,
      );
    }

    console.log("Notifications unread-count route is mounted and requires authentication.");
    return;
  }

  if (response.status !== 200) {
    throw new Error(
      `Expected authenticated GET ${endpoint.pathname} to return 200, received ${response.status}`,
    );
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error("Notifications unread-count endpoint returned invalid JSON.");
  }

  if (
    body.success !== true ||
    !Number.isSafeInteger(body.unreadCount) ||
    body.unreadCount < 0
  ) {
    throw new Error(
      "Notifications unread-count endpoint returned an invalid response.",
    );
  }

  console.log("Notifications unread-count route returned a valid authenticated response.");
}

main().catch((error) => {
  console.error(`Smoke check failed: ${error.message}`);
  process.exitCode = 1;
});
