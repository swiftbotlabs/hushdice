import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const d = await hre.deployments.deploy("HushDice", { from: deployer, log: true });
  console.log(`HushDice contract: `, d.address);
};
export default func;
func.id = "deploy_hushdice";
func.tags = ["HushDice"];
