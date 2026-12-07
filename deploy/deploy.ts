import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const chips = await hre.deployments.deploy("HushChips", { from: deployer, log: true });
  const d = await hre.deployments.deploy("HushDice", { from: deployer, args: [chips.address], log: true });
  console.log(`HushChips contract: `, chips.address);
  console.log(`HushDice contract: `, d.address, `deploy block`, d.receipt?.blockNumber);
};
export default func;
func.id = "deploy_hushdice_v2";
func.tags = ["HushDice"];
