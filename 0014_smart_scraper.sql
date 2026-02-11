-- Smart Scraper tables
-- Adds new tables for the chat-driven scraper while keeping existing VC enrichment tables

CREATE TABLE IF NOT EXISTS `scrapeJobs` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `userId` int NOT NULL,
  `status` enum('pending','processing','completed','failed') NOT NULL DEFAULT 'pending',
  `schema` text NOT NULL,
  `urls` mediumtext NOT NULL,
  `urlCount` int NOT NULL DEFAULT 0,
  `processedCount` int NOT NULL DEFAULT 0,
  `currentUrl` text,
  `errorMessage` text,
  `workerPid` int,
  `heartbeatAt` timestamp NULL,
  `startedAt` timestamp NULL,
  `completedAt` timestamp NULL,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_userId_status` (`userId`, `status`),
  INDEX `idx_status_heartbeat` (`status`, `heartbeatAt`),
  INDEX `idx_status_created` (`status`, `createdAt`)
);

CREATE TABLE IF NOT EXISTS `scrapeResults` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `jobId` int NOT NULL,
  `url` text NOT NULL,
  `status` enum('success','partial','error') NOT NULL DEFAULT 'success',
  `data` mediumtext NOT NULL,
  `confidence` text NOT NULL,
  `pagesScraped` int DEFAULT 0,
  `durationMs` int DEFAULT 0,
  `error` text,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_jobId` (`jobId`)
);

CREATE TABLE IF NOT EXISTS `chatMessages` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `jobId` int NOT NULL,
  `role` enum('user','assistant') NOT NULL,
  `content` text NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_chatMsg_jobId` (`jobId`)
);

-- Add indexes to existing tables (FIX #7)
-- These prevent full table scans on the VC enrichment tables

ALTER TABLE `enrichmentJobs` ADD INDEX IF NOT EXISTS `idx_ej_userId_status` (`userId`, `status`);
ALTER TABLE `enrichmentJobs` ADD INDEX IF NOT EXISTS `idx_ej_status_heartbeat` (`status`, `heartbeatAt`);
ALTER TABLE `enrichedFirms` ADD INDEX IF NOT EXISTS `idx_ef_jobId` (`jobId`);
ALTER TABLE `teamMembers` ADD INDEX IF NOT EXISTS `idx_tm_jobId` (`jobId`);
ALTER TABLE `teamMembers` ADD INDEX IF NOT EXISTS `idx_tm_firmId` (`firmId`);
ALTER TABLE `portfolioCompanies` ADD INDEX IF NOT EXISTS `idx_pc_jobId` (`jobId`);
ALTER TABLE `portfolioCompanies` ADD INDEX IF NOT EXISTS `idx_pc_firmId` (`firmId`);
ALTER TABLE `investmentThesis` ADD INDEX IF NOT EXISTS `idx_it_jobId` (`jobId`);
ALTER TABLE `investmentThesis` ADD INDEX IF NOT EXISTS `idx_it_firmId` (`firmId`);
