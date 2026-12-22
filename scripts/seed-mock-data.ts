import { PrismaClient } from '@prisma/client';
import { seedMockData } from '../src/db/seed';

const prisma = new PrismaClient();

async function main() {
  console.log('Seeding mock data...');

  const summary = await seedMockData(prisma);

  console.log(
    `Seed completed successfully: ${summary.inserted} created, ` +
    `${summary.skipped} skipped (already existed).`,
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
